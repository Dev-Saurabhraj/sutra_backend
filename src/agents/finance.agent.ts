import { THIN_MARGIN } from "../engine/pricing.js";
import { inr, round2 } from "../shared/money.js";
import { shortDate } from "../shared/time.js";
import { upiLink } from "../shared/upi.js";
import { buildOptions } from "./deal-desk.js";
import { Agent, type OrderStateT, type OrderUpdate } from "./order-state.js";

/** Advance policy: more up front when the margin is thin or the order is big (Sutra never holds the money). */
export function advancePct(total: number, marginShare: number): number {
  if (marginShare < THIN_MARGIN) return 50;
  return total >= 100_000 ? 30 : 20;
}

/** The one polite nudge when an advance asked days ago has not come: the same UPI link as the ask. */
export function advanceReminderText(p: { code: string; amount: number; upiId: string; link: string }): { en: string; hi: string } {
  return {
    en: `Namaste 🙏 A gentle reminder for order ${p.code}: the advance of ${inr(p.amount)} has not reached us yet. ` +
      `Please pay to UPI ${p.upiId}:\n${p.link}\nThen reply with the 12-digit UPI reference (UTR). Production starts as soon as it arrives.`,
    hi: `${p.code}: ${inr(p.amount)} एडवांस अभी नहीं आया, ख़रीदार को एक बार याद दिलाया (वही UPI लिंक)।`,
  };
}

/** Finance & compliance: price floor, advance, invoice and e-way bill, payment matching, closing the books. */
export class FinanceAgent extends Agent {
  protected readonly agent = "FINANCE" as const;

  check = async (s: OrderStateT): Promise<OrderUpdate> => {
    const detail = await this.d.orders.detail(s.producerId, s.orderCode!);
    const o = detail.order;
    const proforma = detail.invoices.find((i) => i.kind === "PROFORMA");
    const total = proforma?.total ?? o.qty * o.rate;
    const unitCost = detail.price?.cost.total ?? 0;
    const m = detail.price?.margin ?? { pct: 0, thin: false, belowCost: false };
    const pct = advancePct(total, m.pct / 100);
    const finance = { rate: o.rate, unitCost: round2(unitCost), marginPct: m.pct, thin: m.thin || m.belowCost, total, advancePct: pct };
    await this.log(
      s, "checked price",
      `₹${o.rate}/pc vs cost ₹${round2(unitCost)} → margin ${m.pct}%${finance.thin ? " ⚠ thin" : ""} · order ${inr(total)} → ask ${pct}% advance`,
    );
    return { finance };
  };

  /**
   * AG2: after production and the cluster have answered, the options the buyer can choose from, each with its real
   * blended cost, a walk-away floor (10% margin) and an opening ask. Numbers only from the rules (deal-desk.ts).
   */
  priceOptions = async (s: OrderStateT): Promise<OrderUpdate> => {
    const p = s.production;
    const f = s.finance;
    if (!p || !f || !s.orderCode) return { options: [] };
    const [producer, o] = await Promise.all([this.producer(s), this.order(s)]);
    const options = buildOptions({
      qty: o.qty, wantedBy: p.wantedBy, listRate: o.rate, ownUnitCost: f.unitCost,
      ownProducerId: producer.id, ownProductId: o.product.id, ownMaker: producer.businessName,
      ownByWanted: Math.min(p.qtyByWanted, o.qty), ownFullDate: p.fullDate, partners: s.partners, restDate: s.restDate,
    });
    const target = s.ask?.targetRate ?? null;
    if (options.length > 1 || (target !== null && target < (options[0]?.ask ?? 0))) {
      await this.log(
        s, "priced options",
        options.map((x) => `${x.key}: all by ${shortDate(new Date(x.deliverBy))}, cost ₹${x.unitCost}/pc → floor ₹${x.floor}, ask ₹${x.ask}`).join(" · ") +
          (target !== null ? ` · buyer wants ₹${target}` : ""),
      );
    }
    return { options };
  };

  askAdvance = async (s: OrderStateT): Promise<OrderUpdate> => {
    const pct = s.finance?.advancePct ?? 30;
    const producer = await this.producer(s);
    if (!producer.upiId) {
      await this.log(s, "no advance", "no UPI ID on the profile; production starts without an advance");
      return { stage: "PRODUCTION" };
    }
    const detail = await this.d.orders.requestAdvance(s.producerId, s.orderCode!, pct);
    const amount = detail.order.advance?.amount ?? 0;
    const link = upiLink(producer.upiId, producer.businessName, amount, `Advance ${s.orderCode}`);
    await this.log(s, "asked advance", `${pct}% = ${inr(amount)} straight to ${producer.upiId}`);
    await this.tellBuyer(
      s,
      `To start production please pay an advance of ${inr(amount)} (${pct}%) to UPI ${producer.upiId}:\n${link}\nThen reply with the 12-digit UPI reference (UTR).`,
      `${inr(amount)} (${pct}%) एडवांस का UPI लिंक ख़रीदार को भेजा।`,
    );
    return { stage: "ADVANCE" };
  };

  /** The buyer sent a UTR: record the claim and ask the owner to check the bank (only people confirm money). */
  paymentClaimed = async (s: OrderStateT): Promise<OrderUpdate> => {
    const utr = s.event?.type === "buyer_paid" ? s.event.utr : "";
    const used = await this.d.repo.utrUsedOn(s.producerId, utr);
    if (used) {
      // the same advance reference sent again for the same order: already noted, nothing new to check
      if (used.advance && used.orderCode === s.orderCode && s.stage === "ADVANCE") {
        await this.tellBuyer(s, `UTR ${utr} is already noted; we will confirm as soon as it shows in our account.`);
        return {};
      }
      await this.log(s, "refused UTR", `UTR ${utr} was already given for ${used.orderCode ?? "an earlier payment"} → asked the buyer for this payment's reference`);
      await this.tellBuyer(
        s,
        `UTR ${utr} was already used for an earlier payment${used.orderCode && used.orderCode !== s.orderCode ? ` (order ${used.orderCode})` : ""}. ` +
          `Please check your UPI app and send the 12-digit reference of this payment.`,
      );
      return {};
    }
    if (s.stage === "ADVANCE") {
      await this.d.market.claimAdvance(s.buyerId, s.orderCode!, utr);
      await this.log(s, "advance claimed", `buyer says paid, UTR ${utr} → owner asked to confirm on the order`);
      await this.tellBuyer(s, `Thank you! We will confirm as soon as UTR ${utr} shows in our account.`);
      return {};
    }
    const inv = await this.d.repo.saleInvoice(s.orderCode!);
    const o = await this.order(s);
    await this.d.repos.alerts.create({
      producerId: s.producerId, kind: "PAYMENT", route: "/khata",
      title: `${o.buyer?.business ?? "Buyer"} paid for ${inv?.number ?? o.code}: UTR ${utr}`,
      titleHi: `${o.buyer?.business ?? "ख़रीदार"} ने ${inv?.number ?? o.code} का पैसा भेजा: UTR ${utr}`,
      body: "Check your bank, then settle it in the khata. Sutra closes the order.",
      bodyHi: "बैंक में देखें, फिर खाते में चुकता करें। Sutra ऑर्डर बंद कर देगा।",
    });
    await this.log(s, "payment claimed", `UTR ${utr} for ${inv?.number ?? o.code} → owner asked to settle in khata`);
    await this.tellBuyer(s, `Thank you! Payment reference ${utr} noted; we will confirm once it reaches us.`);
    return {};
  };

  dispatched = async (s: OrderStateT): Promise<OrderUpdate> => {
    const [o, inv, eway] = await Promise.all([this.order(s), this.d.repo.saleInvoice(s.orderCode!), this.d.orders.ewayBill(s.producerId, s.orderCode!)]);
    const total = inv?.total ?? o.qty * o.rate;
    const advance = o.advance?.status === "PAID" ? o.advance.amount : 0;
    const balance = round2(total - advance);
    await this.log(s, "invoiced", `${inv?.number ?? "invoice"} ${inr(total)} · advance ${inr(advance)} · balance ${inr(balance)} in khata`);
    await this.log(s, "e-way bill", eway.required ? `needed: ${eway.reasonEn} → Part A prefilled` : "not needed for this consignment");
    const producer = await this.producer(s);
    const link = producer.upiId && balance > 0 ? `\nPay the balance: ${upiLink(producer.upiId, producer.businessName, balance, inv?.number ?? o.code)}` : "";
    await this.tellBuyer(
      s,
      `🚚 Order ${o.code} dispatched${o.transporter ? ` via ${o.transporter}` : ""}${o.lrNumber ? `, LR ${o.lrNumber}` : ""}.\nInvoice ${inv?.number ?? ""}: ${inr(total)}. Balance due ${inr(balance)}.${link}`,
      `माल भेजा। बिल ${inv?.number ?? ""} ${inr(total)}, बाकी ${inr(balance)} का UPI लिंक ख़रीदार को भेजा।`,
    );
    return { stage: "PAYMENT" };
  };

  close = async (s: OrderStateT): Promise<OrderUpdate> => {
    await this.tellBuyer(s, `Payment received for order ${s.orderCode}. Thank you for your business! 🙏`, `पूरा पैसा मिला। ख़रीदार को धन्यवाद भेजा।`);
    await this.log(s, "books closed", `${s.orderCode} paid in full; khata settled`);
    return {};
  };
}

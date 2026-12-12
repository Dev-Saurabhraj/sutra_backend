import { AppError } from "../core/errors.js";
import { inr } from "../shared/money.js";
import { shortDate } from "../shared/time.js";
import { mergeAsk, orderAskTask, productCandidates } from "./buyer-intake.js";
import { Agent, type OrderStateT, type OrderUpdate } from "./order-state.js";
import {
  buyerReplyTask, dealText, mergeReply, MIN_MARGIN, nextMove, offerText, openingMove, walkText,
  type DealContext, type Negotiation, type OptionKey,
} from "./deal-desk.js";
import { advancePct } from "./finance.agent.js";

const day = (iso: string | null | undefined) => (iso ? shortDate(new Date(iso)) : "");

/** Sales: reads the buyer's WhatsApp, opens the order with a proforma, and keeps the buyer informed. */
export class SalesAgent extends Agent {
  protected readonly agent = "SALES" as const;

  intake = async (s: OrderStateT): Promise<OrderUpdate> => {
    await this.d.repo.updateThread(s.threadId, { status: "RUNNING", waitingFor: null });
    const catalog = await this.d.repo.catalog(s.producerId);
    const now = this.d.clock.now();
    const thought = await this.d.brain.json(orderAskTask(s.message, catalog, now));
    const ask = mergeAsk(thought?.value ?? null, s.message, catalog, now);
    const by = thought?.by ?? "rules";
    if (!ask) {
      await this.log(s, "read WhatsApp", `"${s.message}" → not an order I can price`, by);
      // two products sound alike: ask about just those; nothing named: show what we make
      const tied = productCandidates(s.message, catalog);
      const options = tied.length > 1 ? tied : catalog.slice(0, 6);
      const list = options.map((c) => `• ${c.name} (${inr(c.price)})`).join("\n");
      const ask = tied.length > 1 ? "Which one do you mean, and how many pieces by when?" : "Which product and how many pieces do you need, and by when?";
      await this.tellBuyer(s, `Namaste! ${ask}\n${tied.length > 1 ? "" : "We make:\n"}${list}`);
      return { done: true, stage: "CLOSED" };
    }
    const item = catalog.find((c) => c.id === ask.productId)!;
    await this.log(s, "read WhatsApp", `"${s.message}" → ${ask.qty} × ${item.name}, wanted by ${day(ask.wantedBy)}`, by);

    try {
      const res = await this.d.market.request(s.buyerId, { productId: ask.productId, qty: ask.qty, wantedBy: new Date(ask.wantedBy), note: s.message, split: false });
      const created = res.orders[0]!;
      await this.d.repo.updateThread(s.threadId, { orderCode: created.code });
      await this.log(s, "opened order", `${created.code} · proforma ${created.proforma.number} · ${inr(created.proforma.total)} incl. GST`);
      const next = { ...s, orderCode: created.code };
      await this.tellBuyer(
        next,
        `Thank you! Request ${created.code}: ${ask.qty} × ${item.name}, by ${day(ask.wantedBy)}.\nProforma ${created.proforma.number}: ${inr(created.proforma.total)} incl. GST.\nWe are checking production and materials and will confirm shortly.`,
        `ऑर्डर ${created.code}: ${ask.qty} × ${item.nameHi}, ${day(ask.wantedBy)} तक। प्रोफ़ॉर्मा ${inr(created.proforma.total)}। ख़रीदार को बताया कि जल्द पक्का करेंगे।`,
      );
      return { ask, orderCode: created.code, stage: "OWNER_DECISION" };
    } catch (err) {
      const why = err instanceof AppError ? err.message : "could not open the order";
      await this.log(s, "could not open order", why);
      await this.tellBuyer(s, `Sorry, we can't take this request on WhatsApp: ${why}`);
      return { done: true, stage: "CLOSED" };
    }
  };

  // ------------------------------------------------------------------ AG2 deal desk

  private async dealContext(s: OrderStateT): Promise<DealContext> {
    const o = await this.order(s);
    return {
      code: o.code, qty: o.qty, product: o.product.name, productHi: o.product.nameHi,
      wantedBy: s.production?.wantedBy ?? o.wantedBy?.toISOString() ?? "", buyer: o.buyer?.business ?? "Buyer",
    };
  }

  /** After the plan: put the options to the buyer, take their price straight away, or (nothing to haggle) go to the owner. */
  offer = async (s: OrderStateT): Promise<OrderUpdate> => {
    const target = s.ask?.targetRate ?? null;
    const move = openingMove(target, s.options);
    if (move.kind === "NONE") return {};
    if (move.kind === "ACCEPT") return this.agree(s, move.key, move.price);
    if (move.kind === "WALK") return this.walk(s, move.key, move.best);
    const ctx = await this.dealContext(s);
    const text = offerText(move.negotiation, s.options, ctx, move.final);
    await this.tellBuyer(s, text.en, text.hi);
    await this.log(s, "offered deal", this.offersLine(move.negotiation, target));
    return { deal: { ...move.negotiation, buyerLast: target }, stage: "NEGOTIATION" };
  };

  /** The buyer answered our offer: read it (model, checked by rules), then accept, counter or walk away. */
  negotiate = async (s: OrderStateT): Promise<OrderUpdate> => {
    const text = s.event?.type === "buyer_message" ? s.event.text : "";
    const o = await this.order(s);
    await this.d.repos.orders.addMessage({ producerId: s.producerId, orderId: o.id, sender: "BUYER", text, textEn: text, textHi: null });
    const n = s.deal!;
    const thought = await this.d.brain.json(buyerReplyTask(text, s.options, n));
    const reply = mergeReply(thought?.value ?? null, text, s.options);
    await this.log(s, "read reply", `"${text}" → ${reply.intent.toLowerCase()}${reply.price ? ` ₹${reply.price}` : ""}${reply.option ? ` (${reply.option})` : ""}`, thought?.by ?? "rules");
    const move = nextMove(n, reply, s.options);
    if (move.kind === "ACCEPT") return this.agree(s, move.key, move.price);
    if (move.kind === "WALK") return this.walk(s, move.key, move.best, reply.price ?? n.buyerLast);
    if (move.kind === "NONE") return {};
    const ctx = await this.dealContext(s);
    const out = offerText(move.negotiation, s.options, ctx, move.final);
    await this.tellBuyer(s, out.en, out.hi);
    await this.log(s, "countered", `round ${move.negotiation.round}${move.final ? " (best and final)" : ""}: ${this.offersLine(move.negotiation, reply.price)}`);
    return { deal: move.negotiation };
  };

  private offersLine(n: Negotiation, buyer: number | null) {
    const ours = Object.entries(n.offers).map(([k, v]) => `${k} ₹${v}`).join(" / ");
    return `${buyer ? `buyer ₹${buyer} → ` : ""}we offer ${ours} per piece`;
  }

  /** Deal: re-price the request (revised proforma), set the date the option delivers, and hand it to the owner. */
  private async agree(s: OrderStateT, key: OptionKey, price: number): Promise<OrderUpdate> {
    const option = s.options.find((x) => x.key === key)!;
    const ctx = await this.dealContext(s);
    const buyerFirst = s.ask?.targetRate ?? null;
    const deliverBy = new Date(option.deliverBy);
    // the buyer's date stays theirs unless they chose to wait (OWN_LATER); the deal records what is on time and when all is
    const later = key === "OWN_LATER" && Date.parse(option.deliverBy) > Date.parse(ctx.wantedBy);
    const onTime = later ? ctx.qty : option.onTime;
    const partnered = option.sources.some((x) => x.who === "PARTNER" && x.qty > 0);
    const proforma = await this.d.market.revise(s.producerId, s.orderCode!, {
      rate: price, promisedQtyByWanted: onTime, fullDate: deliverBy,
      ...(later ? { wantedBy: deliverBy } : {}),
      ...(partnered ? { parentCode: `DEAL-${s.orderCode}` } : {}),
      // the owner sees this deal's split and real margin before Accept (partner work orders come only after it)
      dealPlan: {
        key, onTime, deliverBy: option.deliverBy, floor: option.floor, unitCost: option.unitCost,
        sources: option.sources.filter((x) => x.qty > 0).map((x) => ({ who: x.who, maker: x.maker, qty: x.qty, rate: x.unitCost })),
      },
    });
    const text = dealText(option, price, ctx, buyerFirst);
    await this.tellBuyer(s, `${text.en}\nRevised proforma ${proforma.number}: ${inr(proforma.total)} incl. GST.`, text.hi);
    await this.log(
      s, "deal agreed",
      `${key}: ${ctx.qty} × ₹${price} (${buyerFirst ? `buyer opened ₹${buyerFirst}, ` : ""}floor ₹${option.floor}) · margin ${text.marginPct}% · proforma ${proforma.number} ${inr(proforma.total)}`,
    );
    const share = text.marginPct / 100;
    const finance = s.finance
      ? { ...s.finance, rate: price, unitCost: option.unitCost, marginPct: text.marginPct, thin: share < MIN_MARGIN, total: proforma.total, advancePct: advancePct(proforma.total, share) }
      : null;
    const p = s.production;
    const production = p ? { ...p, canMeet: onTime >= ctx.qty, qtyByWanted: onTime, fullDate: option.deliverBy, wantedBy: later ? option.deliverBy : p.wantedBy } : null;
    const deal: Negotiation = { ...(s.deal ?? { round: 0, offers: {}, buyerLast: null }), status: "AGREED", agreed: { key, price } };
    return { deal, chosen: key, finance, production, stage: "OWNER_DECISION" };
  }

  /** No deal above our floor: say so kindly, keep the best price open, and tell the owner. */
  private async walk(s: OrderStateT, key: OptionKey, best: number, buyerLast: number | null = null): Promise<OrderUpdate> {
    const option = s.options.find((x) => x.key === key)!;
    const ctx = await this.dealContext(s);
    const text = walkText(option, best, ctx, buyerLast);
    await this.tellBuyer(s, text.en, text.hi);
    const o = await this.order(s);
    await this.d.repos.alerts.create({
      producerId: s.producerId, kind: "ORDER", route: `/order/${o.code}`,
      title: `No deal on ${o.code}: buyer${buyerLast ? ` stopped at ₹${buyerLast}` : " said no"}, our floor ₹${best}`,
      titleHi: `${o.code} पर सौदा नहीं: ख़रीदार${buyerLast ? ` ₹${buyerLast} पर रुका` : " ने मना किया"}, हमारी न्यूनतम ₹${best}`,
      body: text.en.slice(0, 480), bodyHi: text.hi.slice(0, 480),
    });
    await this.log(s, "walked away", `${buyerLast ? `buyer ₹${buyerLast} < ` : ""}floor ₹${best} (${key}); best price left open 3 days; owner told`);
    return { deal: { ...(s.deal ?? { round: 0, offers: {}, buyerLast }), status: "WALKED", agreed: null }, done: true, stage: "CLOSED" };
  }

  confirm = async (s: OrderStateT): Promise<OrderUpdate> => {
    const o = await this.order(s);
    const p = s.production;
    const promise = !p || p.qtyByWanted >= o.qty
      ? `all ${o.qty} pieces by ${day(o.wantedBy?.toISOString())}`
      : p.qtyByWanted > 0
        ? `${p.qtyByWanted} pieces by ${day(p.wantedBy)}, all ${o.qty} by ${day(p.fullDate)}`
        : `all ${o.qty} pieces by ${day(p.fullDate)}`;
    await this.tellBuyer(s, `✅ Confirmed: order ${o.code}. ${promise}.`, `✅ ऑर्डर ${o.code} पक्का। ख़रीदार को तारीख़ बताई।`);
    return {};
  };

  decline = async (s: OrderStateT): Promise<OrderUpdate> => {
    await this.tellBuyer(s, `Sorry, we can't take order ${s.orderCode} this time. Thank you for asking us.`, `ऑर्डर ${s.orderCode} के लिए माफ़ी भेजी।`);
    await this.log(s, "closed", "owner declined the order");
    return { done: true, stage: "CLOSED" };
  };

  /** The buyer asks something about a running order: answer from the live order, and show the owner. */
  answer = async (s: OrderStateT): Promise<OrderUpdate> => {
    const text = s.event?.type === "buyer_message" ? s.event.text : "";
    const o = await this.order(s);
    await this.d.repos.orders.addMessage({ producerId: s.producerId, orderId: o.id, sender: "BUYER", text, textEn: text, textHi: null });
    const made = Math.min(o.product.stock, o.qty);
    const status: Record<string, string> = {
      QUOTED: "we are confirming it with the factory",
      IN_PRODUCTION: `in production, ${made} of ${o.qty} ready`,
      DISPATCHED: `dispatched${o.lrNumber ? `, LR ${o.lrNumber}` : ""}`,
      DELIVERED: "delivered",
    };
    await this.tellBuyer(s, `Order ${o.code}: ${status[o.status] ?? o.status.toLowerCase()}. The owner has your message too.`);
    return {};
  };

  delivered = async (s: OrderStateT): Promise<OrderUpdate> => {
    await this.log(s, "delivered", `${s.orderCode} marked delivered; on-time rate updated`);
    return {};
  };
}

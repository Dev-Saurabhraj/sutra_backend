import { AppError } from "../core/errors.js";
import { inr } from "../shared/money.js";
import { shortDate } from "../shared/time.js";
import { mergeAsk, orderAskTask, productCandidates } from "./buyer-intake.js";
import { Agent, type OrderStateT, type OrderUpdate } from "./order-state.js";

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

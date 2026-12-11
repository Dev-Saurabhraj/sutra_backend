import { shortDate } from "../shared/time.js";
import { Agent, type OrderStateT, type OrderUpdate } from "./order-state.js";

/** Production: plans the order on the factory's real capacity, and watches the floor until the goods are ready. */
export class ProductionAgent extends Agent {
  protected readonly agent = "PRODUCTION" as const;

  plan = async (s: OrderStateT): Promise<OrderUpdate> => {
    const [producer, o] = await Promise.all([this.producer(s), this.order(s)]);
    const q = await this.d.quotes.forProduct(producer, o.product.id, o.qty, o.wantedBy, o.id);
    if (!q) return {};
    const production = {
      ready: q.ready, perDay: q.perDay, qtyByWanted: q.qtyByWanted, canMeet: q.canMeet,
      fullDate: q.fullDate?.toISOString() ?? null, wantedBy: q.wantedBy.toISOString(),
    };
    const slow = q.counted.length ? ` · ${q.counted.length} day-off event(s) counted` : "";
    await this.log(
      s, "planned production",
      `${q.ready} ready now · ${q.perDay}/day on ${producer.machines} machines after other orders${slow} → ` +
        (q.canMeet ? `all ${o.qty} by ${shortDate(q.wantedBy)} ✓` : `${q.qtyByWanted} by ${shortDate(q.wantedBy)}, all ${o.qty} by ${shortDate(q.fullDate)}`),
    );
    return { production };
  };

  started = async (s: OrderStateT): Promise<OrderUpdate> => {
    const o = await this.order(s);
    await this.log(s, "production on", `advance in, ${o.code} goes on the floor: ${o.qty} × ${o.product.name}`);
    await this.tellBuyer(s, `Advance received, thank you. Production of your ${o.qty} × ${o.product.name} has started.`, `एडवांस मिला। ${o.qty} ${o.product.nameHi} का काम शुरू।`);
    return { stage: "PRODUCTION" };
  };

  /** Something was made: is this order's quantity now in stock? */
  progress = async (s: OrderStateT): Promise<OrderUpdate> => {
    const o = await this.order(s);
    const made = Math.min(o.product.stock, o.qty);
    if (o.product.stock < o.qty) {
      await this.log(s, "floor update", `${made} of ${o.qty} ${o.product.name} ready (${Math.round((made / o.qty) * 100)}%)`);
      return {};
    }
    await this.log(s, "ready to ship", `all ${o.qty} ${o.product.name} in stock → asking owner to dispatch`);
    await this.d.repos.alerts.create({
      producerId: s.producerId, kind: "ORDER", route: `/order/${o.code}`,
      title: `${o.code} is ready: ${o.qty} ${o.product.name}. Dispatch?`, titleHi: `${o.code} तैयार: ${o.qty} ${o.product.nameHi}। भेज दें?`,
      body: "Sutra will make the tax invoice, check the e-way bill and tell the buyer.",
      bodyHi: "Sutra बिल बनाएगा, ई-वे बिल देखेगा और ख़रीदार को बताएगा।",
    });
    await this.tellBuyer(s, `Good news: all ${o.qty} pieces of order ${o.code} are ready. Dispatch soon.`, `${o.code} का पूरा माल तैयार, ख़रीदार को बताया।`);
    return { stage: "DISPATCH" };
  };
}

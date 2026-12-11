import { inr } from "../shared/money.js";
import { shortDate } from "../shared/time.js";
import type { PartnerCapacity } from "./deal-desk.js";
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
    if (q.canMeet || !producer.cluster) return { production };
    return { production, ...(await this.askCluster(s, producer, o, q.qtyByWanted, q.wantedBy)) };
  };

  /** AG2: our looms fall short by the date: how many can the cluster's other makers of this product make by then? */
  private async askCluster(
    s: OrderStateT,
    producer: { id: string; machines: number; cluster: { id: string; name: string } | null },
    o: { id: string; qty: number; product: { id: string } },
    ownByWanted: number,
    wantedBy: Date,
  ): Promise<Pick<OrderUpdate, "partners" | "restDate">> {
    const item = (await this.d.repo.catalog(s.producerId)).find((c) => c.id === o.product.id);
    const gap = o.qty - ownByWanted;
    if (!item || gap <= 0) return {};
    let partners: PartnerCapacity[] = [];
    try {
      const split = await this.d.cluster.split(producer.cluster!.id, { category: item.category, qty: gap, wantedBy });
      partners = split.rows
        .filter((r) => r.producerId !== s.producerId && r.capacity > 0)
        .map((r) => ({ producerId: r.producerId, productId: r.productId, maker: r.maker, capacity: Math.min(r.capacity, gap), rate: r.rate }));
    } catch {
      partners = []; // no other maker of this product in the cluster
    }
    const covered = Math.min(gap, partners.reduce((a, p) => a + p.capacity, 0));
    const rest = gap - covered;
    // our own looms finish what's left after the date: the date they'd finish own-by-date + the rest
    const restQuote = rest > 0 ? await this.d.quotes.forProduct(producer, o.product.id, ownByWanted + rest, wantedBy, o.id) : null;
    const restDate = restQuote?.fullDate?.toISOString() ?? null;
    await this.log(
      s, "asked cluster",
      partners.length
        // offered, not chosen: the deal desk then takes the cheapest of them first (the buyer's offer names only those)
        ? `${producer.cluster!.name}: ${partners.length} makers offered free looms for ${covered} of the ${gap} short by ${shortDate(wantedBy)}, cheapest used first ` +
            `(${partners.slice(0, 4).map((p) => `${p.maker} ${p.capacity}`).join(", ")}${partners.length > 4 ? ", …" : ""})` +
            (rest > 0 ? ` · our looms do the last ${rest} by ${shortDate(restQuote?.fullDate)}` : "")
        : `${producer.cluster!.name}: no other maker of ${item.category} has looms free by ${shortDate(wantedBy)}`,
    );
    return { partners, restDate };
  }

  /**
   * Owner accepted a deal that uses the cluster: one work request per partner maker, grouped with this order under
   * DEAL-<code>, each with an alert in the partner's own app (they accept it there, as any order).
   */
  share = async (s: OrderStateT): Promise<OrderUpdate> => {
    const option = s.options.find((x) => x.key === s.chosen);
    const parts = option?.sources.filter((x) => x.who === "PARTNER" && x.qty > 0) ?? [];
    if (!parts.length) return {};
    const [producer, o] = await Promise.all([this.producer(s), this.order(s)]);
    const group = `DEAL-${o.code}`;
    const sent: string[] = [];
    // partners weave the BUYER's design on their own looms of the same kind: "Asharfi Buti" from "…Saree: Asharfi Buti"
    const design = o.product.name.includes(":") ? o.product.name.split(":").slice(1).join(":").trim() : o.product.name;
    const designHi = o.product.nameHi.includes(":") ? o.product.nameHi.split(":").slice(1).join(":").trim() : o.product.nameHi;
    // the kind of piece, as the buyer named it ("Chanderi Silk-Cotton Saree"), and its plural for the note
    const kind = o.product.name.split(":")[0]!.trim();
    const kindHi = o.product.nameHi.split(":")[0]!.trim();
    const many = (n: number) => (n === 1 || /s$/i.test(kind) ? kind : `${kind}s`);
    await this.d.repos.orders.update(o.id, { parentCode: group });
    for (const p of parts) {
      const code = `SUT-${await this.d.repos.counters.next("order", 1001)}`;
      const by = new Date(p.by);
      const created = await this.d.repos.orders.create({
        code, producerId: p.producerId, productId: p.productId, channel: "DIRECT", status: "QUOTED", qty: p.qty, rate: p.unitCost, wantedBy: by,
        quoteNote: `${group}: ${p.qty} of ${o.qty} for ${producer.businessName} (order ${o.code}), design "${design}"`,
      });
      await this.d.repos.orders.update(created.id, { parentCode: group });
      const en = `${producer.businessName} asks you to weave ${p.qty} ${many(p.qty)} (of their ${o.qty}) in their buyer's design "${design}", at ${inr(p.unitCost)}/pc by ${shortDate(by)}, for their order ${o.code}. Sutra planned it on your free looms.`;
      const hi = `${producer.businessName} ने अपने ${o.qty} के ऑर्डर ${o.code} में से ${p.qty} ${kindHi} उनके ख़रीदार के डिज़ाइन "${designHi}" में ${inr(p.unitCost)}/पीस पर ${shortDate(by, "hi")} तक माँगे हैं। आपके ख़ाली लूम देखकर Sutra ने बाँटा।`;
      await this.d.repos.orders.addMessage({ producerId: p.producerId, orderId: created.id, sender: "SUTRA", text: hi, textHi: hi, textEn: en });
      await this.d.repos.alerts.create({
        producerId: p.producerId, kind: "ORDER", route: `/order/${code}`,
        title: `Cluster work: ${p.qty} ${o.product.name} for ${producer.businessName}`,
        titleHi: `क्लस्टर का काम: ${producer.businessName} के लिए ${p.qty} ${o.product.nameHi}`,
        body: en.slice(0, 480), bodyHi: hi.slice(0, 480),
      });
      sent.push(`${p.maker} ${p.qty} (${code})`);
    }
    await this.log(s, "shared work", `${group}: ${sent.join(", ")} · each partner accepts in their own app`);
    return {};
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

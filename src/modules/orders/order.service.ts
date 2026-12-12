import type { OrderStatus } from "@prisma/client";
import { AppError } from "../../core/errors.js";
import type { FileStore } from "../../core/file-store.js";
import type { EventBus } from "../../events/event-bus.js";
import type { Repositories, UnitOfWork } from "../../data/unit-of-work.js";
import type { Translator } from "../../ai/translator.js";
import { availableActions, deliveredOnTime, nextStatus, updatedOnTimeRate, type OrderAction, type OrderStatusKind } from "../../engine/order-flow.js";
import { dealPriceCheck, isDealMain, margin, unitCost, type PriceCheck } from "../../engine/pricing.js";
import { dealPartners, dealSplit, parseDealPlan } from "../../engine/deal-split.js";
import { stateForCity } from "../../shared/gst/states.js";
import { ewayBillFields, ewayBillNeed } from "../../shared/gst/eway-bill.js";
import { inr, round2 } from "../../shared/money.js";

/** Crafts treated as handicraft goods for the e-way bill rule (CBIC handicraft list). */
const HANDICRAFT_INDUSTRIES = ["handloom", "brass", "pottery", "toys"];
import { shortDate, type Clock } from "../../shared/time.js";
import type { QuoteService } from "../quotes/quote.service.js";
import type { InventoryService, SaleBuyer } from "../inventory/inventory.service.js";
import type { ProducerProfile } from "../producers/producer.repository.js";
import type { OrderRow } from "./order.repository.js";

export type OrderTab = "new" | "active" | "done";
const TABS: Record<OrderTab, OrderStatus[]> = {
  new: ["QUOTED"],
  active: ["CONFIRMED", "IN_PRODUCTION", "DISPATCHED"],
  done: ["DELIVERED", "DECLINED"],
};

export type DispatchInput = { transporter?: string; lrNumber?: string; vehicleNo?: string; photo?: { base64: string; mediaType: string } };

/** Advances only for orders being made: before dispatch, after the maker has said yes. */
const ADVANCE_STAGES = ["CONFIRMED", "IN_PRODUCTION"];

/** The orders inbox: answer requests honestly, move orders through their stages, talk to the buyer. */
export class OrderService {
  constructor(
    private readonly repos: Repositories,
    private readonly uow: UnitOfWork,
    private readonly inventory: InventoryService,
    private readonly translator: Translator,
    private readonly quotes: QuoteService,
    private readonly files: FileStore,
    private readonly clock: Clock,
    private readonly bus?: EventBus,
  ) {}

  async inbox(producerId: string, tab: OrderTab) {
    const [orders, counts] = await Promise.all([
      this.repos.orders.list(producerId, TABS[tab]),
      Promise.all((Object.keys(TABS) as OrderTab[]).map(async (t) => [t, await this.repos.orders.countByStatus(producerId, TABS[t])] as const)),
    ]);
    return { tab, counts: Object.fromEntries(counts), orders };
  }

  /** Everything needed to decide on an order: can I deliver, is the price worth it, what the buyer said. */
  async detail(producerId: string, code: string) {
    const producer = await this.producer(producerId);
    const order = await this.order(producerId, code);
    const [canDeliver, ownPrice, messages, invoices, group, storedPlan] = await Promise.all([
      this.canDeliver(producer, order),
      this.priceCheck(producerId, order),
      this.repos.orders.messages(order.id),
      this.repos.orders.invoices(order.id),
      order.parentCode ? this.repos.orders.group(order.parentCode) : Promise.resolve([]),
      this.repos.orders.dealPlanOf(order.id),
    ]);
    // AG2: on the main order of a deal, what is kept per piece counts what the cluster weavers are paid: from their
    // work orders once they exist, before Accept from the deal the agents agreed
    const plan = parseDealPlan(storedPlan);
    const partnerOrders = isDealMain(order)
      ? group.filter((g) => g.code !== order.code).map((g) => ({ maker: g.producer.businessName, qty: g.qty, rate: Number(g.rate) }))
      : [];
    const { partners } = dealPartners(partnerOrders, plan);
    const price = ownPrice && partners.length ? dealPriceCheck(ownPrice, order.qty, partners) : ownPrice;
    return {
      order,
      actions: availableActions(order.status as OrderStatusKind),
      canDeliver,
      price,
      messages: messages.map((m) => ({
        id: m.id, sender: m.sender, text: m.text, textHi: m.textHi, textEn: m.textEn, createdAt: m.createdAt,
        translated: m.sender === "BUYER" ? !!m.textHi && m.textHi !== m.text : !!m.textEn && m.textEn !== m.text,
      })),
      invoices: invoices.map((i) => ({ ...i, total: Number(i.total) })),
      // a buyer's request shared across makers: who else is making the rest
      group: group.filter((g) => g.code !== order.code).map((g) => ({ code: g.code, qty: g.qty, status: g.status, maker: g.producer.businessName })),
      // own looms vs cluster weavers: null when the order is not a deal
      dealSplit: dealSplit(order.qty, partnerOrders, plan),
    };
  }

  async respond(producerId: string, code: string, accept: boolean) {
    const producer = await this.producer(producerId);
    const order = await this.order(producerId, code);
    const to = this.transition(order, accept ? "accept" : "decline");
    // AG2: a deal the agents agreed with cluster help already carries its promise; own looms alone would understate it
    const dealPromise = order.parentCode?.startsWith("DEAL-") && order.fullDate
      ? { qtyByWanted: order.promisedQtyByWanted ?? order.qty, fullDate: order.fullDate }
      : null;
    const plan = accept ? (dealPromise ?? (await this.canDeliver(producer, order))) : null;
    await this.uow.run(async (repos) => {
      await repos.orders.update(order.id, {
        status: to,
        ...(plan ? { promisedQtyByWanted: plan.qtyByWanted, fullDate: plan.fullDate } : {}),
      });
      const wanted = order.wantedBy;
      const [hi, en] = accept && plan
        ? [
            `ऑर्डर मंज़ूर। ${plan.qtyByWanted} पीस ${shortDate(wanted, "hi")} तक, पूरे ${order.qty} ${shortDate(plan.fullDate, "hi")} तक।`,
            `Order accepted. ${plan.qtyByWanted} pieces by ${shortDate(wanted)}, all ${order.qty} by ${shortDate(plan.fullDate)}.`,
          ]
        : ["माफ़ कीजिए, इस बार यह ऑर्डर नहीं ले पाएँगे।", "Sorry, we can't take this order this time."];
      await repos.orders.addMessage({ producerId, orderId: order.id, sender: "PRODUCER", text: hi, textHi: hi, textEn: en });
      await repos.alerts.markRead(producerId, undefined, "ORDER");
      if (!accept) await this.withdrawDealAsks(repos, producer, order, "declined");
    });
    await this.bus?.publish("order.responded", { producerId, code, accepted: accept });
    return this.detail(producerId, code);
  }

  /** Goods leave: tax invoice (or bill of supply), money to collect, and proof the buyer can see. */
  async dispatch(producerId: string, code: string, input: DispatchInput) {
    const producer = await this.producer(producerId);
    const order = await this.order(producerId, code);
    const to = this.transition(order, "dispatch");
    if (order.product.stock < order.qty) {
      throw AppError.conflict("NOT_READY", `Only ${order.product.stock} of ${order.qty} pieces are in stock. Record what was made first, then dispatch.`);
    }
    const photo = input.photo
      ? await this.files.save(`dispatch-${producerId}`, Buffer.from(input.photo.base64, "base64"), input.photo.mediaType.split("/")[1] ?? "jpg")
      : null;
    const now = this.clock.now();
    await this.uow.run(async (repos) => {
      await this.inventory.shipIn(repos, producer, {
        productId: order.product.id, qty: order.qty, rate: order.rate, buyer: this.buyerOf(order, producer), orderId: order.id, source: "APP",
        // an advance already received is not owed again
        alreadyPaid: order.advance?.status === "PAID" ? order.advance.amount : 0,
      });
      await repos.orders.update(order.id, {
        status: to, dispatchedAt: now, transporter: input.transporter || null, lrNumber: input.lrNumber || null, dispatchPhoto: photo,
        vehicleNo: input.vehicleNo?.toUpperCase().replace(/\s+/g, "") || null,
      });
      const via = [input.transporter, input.lrNumber ? `LR ${input.lrNumber}` : ""].filter(Boolean).join(", ");
      const hi = `माल भेज दिया${via ? ` (${via})` : ""}। बिल साथ में है।`;
      const en = `Dispatched today${via ? ` via ${via}` : ""}. The invoice is attached to the order.`;
      await repos.orders.addMessage({ producerId, orderId: order.id, sender: "PRODUCER", text: hi, textHi: hi, textEn: en });
      await this.withdrawDealAsks(repos, producer, order, "dispatched");
    });
    await this.bus?.publish("order.dispatched", { producerId, code });
    return this.detail(producerId, code);
  }

  async deliver(producerId: string, code: string) {
    const producer = await this.producer(producerId);
    const order = await this.order(producerId, code);
    const to = this.transition(order, "deliver");
    const now = this.clock.now();
    await this.uow.run(async (repos) => {
      await repos.orders.update(order.id, { status: to, deliveredAt: now });
      await repos.producers.recordDelivery(producerId, updatedOnTimeRate(producer.onTimeRate, producer.ordersDone, deliveredOnTime(order.wantedBy, now)));
    });
    await this.bus?.publish("order.delivered", { producerId, code });
    return this.detail(producerId, code);
  }

  /** The producer writes in Hindi; the buyer reads English (the original is always kept). */
  async message(producerId: string, code: string, text: string) {
    const order = await this.order(producerId, code);
    const clean = text.trim();
    const en = await this.translator.translate(clean, "en");
    await this.repos.orders.addMessage({ producerId, orderId: order.id, sender: "PRODUCER", text: clean, textHi: clean, textEn: en ?? clean });
    return this.detail(producerId, code);
  }

  /** B8: ask the buyer for part of the money before making. Paid straight to the maker's UPI ID. */
  async requestAdvance(producerId: string, code: string, pct: number) {
    const producer = await this.producer(producerId);
    const order = await this.order(producerId, code);
    if (!ADVANCE_STAGES.includes(order.status)) throw AppError.conflict("WRONG_STAGE", "Ask for an advance after accepting and before dispatch");
    if (order.advance?.status === "PAID") throw AppError.conflict("ADVANCE_PAID", "The advance for this order is already paid");
    if (!producer.upiId) throw AppError.badRequest("NO_UPI", "Add your UPI ID in your profile first, so the buyer can pay you directly");
    const doc = await this.repos.orders.saleDocument(order.id);
    const total = doc?.total ?? order.qty * order.rate;
    const amount = round2((total * pct) / 100);
    await this.uow.run(async (repos) => {
      await repos.orders.update(order.id, { advanceAmount: amount, advanceStatus: "REQUESTED", advanceRequestedAt: this.clock.now(), advanceRef: null, advancePaidAt: null });
      const en = `Please pay an advance of ${inr(amount)} (${pct}%) to start production. It goes straight to ${producer.businessName}'s UPI ID ${producer.upiId}.`;
      const hi = `उत्पादन शुरू करने के लिए ${inr(amount)} (${pct}%) एडवांस माँगा। पैसा सीधे आपके UPI ${producer.upiId} में आएगा।`;
      await repos.orders.addMessage({ producerId, orderId: order.id, sender: "PRODUCER", text: hi, textHi: hi, textEn: en });
    });
    return this.detail(producerId, code);
  }

  /** The maker saw the money arrive. */
  async confirmAdvance(producerId: string, code: string) {
    const order = await this.order(producerId, code);
    if (!order.advance) throw AppError.conflict("NO_ADVANCE", "No advance was asked for this order");
    if (order.advance.status === "PAID") return this.detail(producerId, code);
    await this.uow.run(async (repos) => {
      await repos.orders.update(order.id, { advanceStatus: "PAID", advancePaidAt: this.clock.now() });
      const hi = `एडवांस ${inr(order.advance!.amount)} मिल गया, धन्यवाद। काम शुरू है।`;
      const en = `Advance of ${inr(order.advance!.amount)} received, thank you. Production is on.`;
      await repos.orders.addMessage({ producerId, orderId: order.id, sender: "PRODUCER", text: hi, textHi: hi, textEn: en });
    });
    await this.bus?.publish("order.advanceConfirmed", { producerId, code });
    return this.detail(producerId, code);
  }

  /** X6: does this consignment need an e-way bill, and the fields to fill on the portal. */
  async ewayBill(producerId: string, code: string) {
    const producer = await this.producer(producerId);
    const order = await this.order(producerId, code);
    const doc = await this.repos.orders.saleDocument(order.id);
    const buyer = this.buyerOf(order, producer);
    const value = doc?.total ?? order.qty * order.rate;
    const input = {
      docType: (doc?.kind ?? "TAX") as "TAX" | "BILL_OF_SUPPLY" | "PROFORMA",
      docNo: doc?.number ?? order.code, docDate: doc?.issuedAt ?? this.clock.now(),
      value, taxable: doc?.taxable ?? order.qty * order.rate, cgst: doc?.cgst ?? 0, sgst: doc?.sgst ?? 0, igst: doc?.igst ?? 0,
      gstRate: doc?.gstRate ?? 0, hsn: doc?.hsn ?? "", item: doc?.itemName ?? order.product.name, qty: order.qty,
      from: { gstin: producer.gstin, name: producer.businessName, state: producer.state, city: producer.city },
      to: { gstin: buyer.gstin, name: buyer.name, state: buyer.state },
      transporter: order.transporter, lrNumber: order.lrNumber, vehicleNo: order.vehicleNo,
      handicraft: HANDICRAFT_INDUSTRIES.includes(producer.industry.key),
    };
    return { ...ewayBillNeed(input), finalDocument: !!doc && doc.kind !== "PROFORMA", ...ewayBillFields(input) };
  }

  /** Proof of dispatch photo (only the producer sees it here; the buyer portal will get its own link). */
  async dispatchPhoto(producerId: string, code: string): Promise<{ bytes: Buffer; mediaType: string }> {
    const order = await this.repos.orders.byCode(producerId, code);
    const stored = order ? await this.repos.orders.dispatchPhotoPath(order.id) : null;
    const bytes = stored ? await this.files.read(stored) : null;
    if (!stored || !bytes) throw AppError.notFound("Dispatch photo");
    const ext = stored.split(".").pop() ?? "jpg";
    return { bytes, mediaType: ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg" };
  }

  // ---------------------------------------------------------------- helpers

  /** Live answer from the shared quote service (stock, machines, other orders, lead times, capacity calendar). */
  private async canDeliver(producer: ProducerProfile, order: OrderRow) {
    if (!["QUOTED", "CONFIRMED", "IN_PRODUCTION"].includes(order.status)) return null;
    return this.quotes.forProduct(producer, order.product.id, order.qty, order.wantedBy, order.id);
  }

  /** Price floor: materials by recipe at latest rates + piece wages, against the order's rate. */
  private async priceCheck(producerId: string, order: OrderRow): Promise<PriceCheck | null> {
    const [product, workers] = await Promise.all([this.repos.stock.recipeDetails(producerId, order.product.id), this.repos.labour.workers(producerId)]);
    if (!product) return null;
    const pieceRates = workers.filter((w) => w.wageType === "PIECE" && w.productId === product.id).map((w) => w.rate);
    const labour = pieceRates.length ? pieceRates.reduce((a, b) => a + b, 0) / pieceRates.length : 0;
    const cost = unitCost(product.recipe, labour);
    return { rate: order.rate, cost, margin: margin(order.rate, cost.total), labourKnown: pieceRates.length > 0 };
  }

  /**
   * AG2: once the main order of a deal is sent or turned down, the partner asks nobody answered are no longer
   * needed: withdraw them, with a note in the partner's order chat, so no one weaves for an order that is gone.
   */
  private async withdrawDealAsks(repos: Repositories, producer: ProducerProfile, order: OrderRow, why: "dispatched" | "declined") {
    if (!isDealMain(order)) return;
    for (const ask of await repos.orders.openDealAsks(order.parentCode!, order.code)) {
      await repos.orders.update(ask.id, { status: "DECLINED" });
      const en = why === "dispatched"
        ? `Withdrawn: ${producer.businessName} has already sent order ${order.code} to the buyer, so this part is no longer needed.`
        : `Withdrawn: ${producer.businessName} turned down order ${order.code}, so this part is no longer needed.`;
      const hi = why === "dispatched"
        ? `वापस लिया: ${producer.businessName} ने ऑर्डर ${order.code} ख़रीदार को भेज दिया, यह हिस्सा अब नहीं चाहिए।`
        : `वापस लिया: ${producer.businessName} ने ऑर्डर ${order.code} नहीं लिया, यह हिस्सा अब नहीं चाहिए।`;
      await repos.orders.addMessage({ producerId: ask.producerId, orderId: ask.id, sender: "SUTRA", text: hi, textHi: hi, textEn: en });
    }
  }

  private transition(order: OrderRow, action: OrderAction): OrderStatusKind {
    const to = nextStatus(order.status as OrderStatusKind, action);
    if (!to) throw AppError.conflict("WRONG_STAGE", `This order is ${order.status.toLowerCase().replace("_", " ")}; it can't ${action} now`);
    return to;
  }

  private buyerOf(order: OrderRow, producer: ProducerProfile): SaleBuyer {
    const b = order.buyer;
    if (!b) return { id: null, name: `Customer, ${producer.city}`, gstin: null, state: producer.state };
    return { id: b.id, name: `${b.business}, ${b.city}`, gstin: b.gstin, state: b.state || stateForCity(b.city) || producer.state };
  }

  private async order(producerId: string, code: string): Promise<OrderRow> {
    const o = await this.repos.orders.byCode(producerId, code);
    if (!o) throw AppError.notFound("Order");
    return o;
  }

  private async producer(producerId: string): Promise<ProducerProfile> {
    const p = await this.repos.producers.findProfile(producerId);
    if (!p) throw AppError.notFound("Producer");
    return p;
  }
}

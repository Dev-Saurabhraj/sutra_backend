import { Annotation } from "@langchain/langgraph";
import type { Repositories } from "../data/unit-of-work.js";
import type { Clock } from "../shared/time.js";
import type { MarketService } from "../modules/market/market.service.js";
import type { OrderService } from "../modules/orders/order.service.js";
import type { QuoteService } from "../modules/quotes/quote.service.js";
import type { StockService } from "../modules/stock/stock.service.js";
import type { WhatsAppSender } from "../modules/whatsapp/whatsapp.js";
import type { AgentBrain } from "./brain.js";
import type { AgentName, AgentRepository } from "./agent.repository.js";
import type { OrderAsk } from "./buyer-intake.js";
import type { DealOption, Negotiation, OptionKey, PartnerCapacity } from "./deal-desk.js";
import type { ClusterService } from "../modules/cluster/cluster.service.js";
import type { AgentJournal } from "./journal.js";

/** Where an order's agents are in its life. Each one is something the graph waits for. */
export type Stage = "INTAKE" | "NEGOTIATION" | "OWNER_DECISION" | "ADVANCE" | "PRODUCTION" | "DISPATCH" | "PAYMENT" | "CLOSED";

/** What wakes a waiting order: the owner in the app, the buyer on WhatsApp, or the factory floor. */
export type AgentEvent =
  | { type: "owner_decided"; accepted: boolean }
  | { type: "advance_confirmed" }
  | { type: "produced" }
  | { type: "dispatched" }
  | { type: "delivered" }
  | { type: "settled" }
  | { type: "buyer_paid"; utr: string; text: string }
  | { type: "buyer_message"; text: string };

export type ProductionView = { ready: number; perDay: number; qtyByWanted: number; fullDate: string | null; wantedBy: string; canMeet: boolean };
export type MaterialLine = { materialId: string; name: string; nameHi: string; unit: string; needQty: number; supplierName: string; orderBy: string };
export type FinanceView = { rate: number; unitCost: number; marginPct: number; thin: boolean; total: number; advancePct: number };

const last = <T>(init: () => T) => Annotation<T>({ reducer: (_old, next) => next, default: init });

/** LangGraph state for one order. The Postgres checkpointer keeps it between events, across days and restarts. */
export const OrderState = Annotation.Root({
  threadId: Annotation<string>,
  producerId: Annotation<string>,
  buyerId: Annotation<string>,
  buyerPhone: Annotation<string>,
  message: Annotation<string>,
  ask: last<OrderAsk | null>(() => null),
  orderCode: last<string | null>(() => null),
  production: last<ProductionView | null>(() => null),
  materials: last<MaterialLine[]>(() => []),
  finance: last<FinanceView | null>(() => null),
  // AG2 deal desk: cluster capacity, the options put to the buyer, the haggling, and what was agreed
  partners: last<PartnerCapacity[]>(() => []),
  restDate: last<string | null>(() => null),
  options: last<DealOption[]>(() => []),
  deal: last<Negotiation | null>(() => null),
  chosen: last<OptionKey | null>(() => null),
  stage: last<Stage>(() => "INTAKE"),
  event: last<AgentEvent | null>(() => null),
  done: last<boolean>(() => false),
});
export type OrderStateT = typeof OrderState.State;
export type OrderUpdate = typeof OrderState.Update;

/** Everything the agents may use: the app's own services are their tools. */
export type AgentDeps = {
  repo: AgentRepository;
  journal: AgentJournal;
  brain: AgentBrain;
  repos: Repositories;
  market: MarketService;
  orders: OrderService;
  quotes: QuoteService;
  stock: StockService;
  /** AG2: the cluster's other makers, for capacity the unit doesn't have. */
  cluster: Pick<ClusterService, "split">;
  whatsapp: WhatsAppSender;
  clock: Clock;
};

/** Small base so each agent writes its journal lines and WhatsApp messages the same way. */
export abstract class Agent {
  protected abstract readonly agent: AgentName;
  constructor(protected readonly d: AgentDeps) {}

  protected log(s: OrderStateT, action: string, detail: string, brain?: string | null) {
    return this.d.journal.step({ threadId: s.threadId, producerId: s.producerId }, this.agent, action, detail, brain);
  }

  /** WhatsApp to the buyer, also kept in the order's chat so the owner sees exactly what was said. */
  protected async tellBuyer(s: OrderStateT, en: string, hi?: string) {
    await this.d.whatsapp.send(s.buyerPhone, en);
    const order = s.orderCode ? await this.d.repos.orders.byCode(s.producerId, s.orderCode) : null;
    if (order) await this.d.repos.orders.addMessage({ producerId: s.producerId, orderId: order.id, sender: "SUTRA", text: hi ?? en, textHi: hi ?? null, textEn: en });
    // the journal is the audit trail: keep the whole message (UPI links, amounts); viewers shorten it for display
    await this.log(s, "whatsapp → buyer", en.replace(/\s+/g, " ").trim());
  }

  protected async order(s: OrderStateT) {
    const o = s.orderCode ? await this.d.repos.orders.byCode(s.producerId, s.orderCode) : null;
    if (!o) throw new Error(`order ${s.orderCode} not found`);
    return o;
  }

  protected async producer(s: OrderStateT) {
    const p = await this.d.repos.producers.findProfile(s.producerId);
    if (!p) throw new Error("producer not found");
    return p;
  }
}

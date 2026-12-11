import { randomBytes } from "node:crypto";
import { Command, type BaseCheckpointSaver } from "@langchain/langgraph";
import type { Logger } from "../core/logger.js";
import type { EventBus } from "../events/event-bus.js";
import type { BuyerDesk } from "../modules/whatsapp/whatsapp.js";
import { looksLikeOrder, utrIn } from "./buyer-intake.js";
import { buildOrderGraph, type OrderGraph } from "./order-graph.js";
import type { AgentDeps, AgentEvent, OrderStateT } from "./order-state.js";

/** How long a buyer's replies count as part of an open negotiation (walkText keeps our best price open as long). */
const OFFER_VALID_MS = 3 * 86_400_000;

/**
 * Runs the agents in the background. A buyer's WhatsApp starts an order's graph; what the owner does in the app
 * (and what the buyer sends later) resumes it. Work is done one job at a time, off the request path, so the app
 * and the WhatsApp webhook answer at once and two events for one order never race.
 */
export class AgentRunner implements BuyerDesk {
  private graph?: Promise<OrderGraph>;
  private queue: Promise<unknown> = Promise.resolve();
  private checkpointer?: BaseCheckpointSaver;

  constructor(
    private readonly d: AgentDeps,
    private readonly makeCheckpointer: () => Promise<BaseCheckpointSaver>,
    private readonly businessPhone: string,
    private readonly logger: Logger,
  ) {}

  /** Wire the app's events to the order graphs. */
  register(bus: EventBus): void {
    bus.on("order.responded", async (e) => this.forOrder(e.code, { type: "owner_decided", accepted: e.accepted }));
    bus.on("order.advanceConfirmed", async (e) => this.forOrder(e.code, { type: "advance_confirmed" }));
    bus.on("order.dispatched", async (e) => this.forOrder(e.code, { type: "dispatched" }));
    bus.on("order.delivered", async (e) => this.forOrder(e.code, { type: "delivered" }));
    // something was made on the floor: every order waiting on production checks its stock
    bus.on("stock.materialsConsumed", async (e) =>
      this.enqueue(async () => {
        for (const t of await this.d.repo.waitingThreads(e.producerId)) {
          if (t.waitingFor === "ADVANCE" || t.waitingFor === "PRODUCTION") await this.resume(t.id, { type: "produced" });
        }
      }),
    );
    bus.on("khata.settled", async (e) =>
      this.enqueue(async () => {
        const invoiceNo = await this.d.repo.ledgerInvoiceNo(e.producerId, e.entryId);
        if (!invoiceNo) return;
        for (const t of await this.d.repo.waitingThreads(e.producerId)) {
          if (t.waitingFor === "PAYMENT" && (await this.d.repo.saleInvoice(t.orderCode!))?.number === invoiceNo) await this.resume(t.id, { type: "settled" });
        }
      }),
    );
  }

  /** WhatsApp from someone who isn't a maker: a buyer writing to the business. */
  receive(from: string, text: string): void {
    this.enqueue(() => this.onBuyerMessage(from, text));
  }

  /** Wait for queued work (tests and the demo CLI). */
  idle(): Promise<unknown> {
    return this.queue;
  }

  async stop(): Promise<void> {
    await this.queue;
    const cp = this.checkpointer as (BaseCheckpointSaver & { end?: () => Promise<void> }) | undefined;
    await cp?.end?.();
  }

  // ------------------------------------------------------------------ internals

  private enqueue(job: () => Promise<unknown>): void {
    this.queue = this.queue.then(job).catch((err) => this.logger.error({ err }, "agent job failed"));
  }

  private forOrder(code: string, event: AgentEvent): void {
    this.enqueue(async () => {
      const t = await this.d.repo.threadByOrder(code);
      if (t?.status === "WAITING") await this.resume(t.id, event);
    });
  }

  private async onBuyerMessage(from: string, text: string) {
    const producerId = await this.d.repo.producerIdByPhone(this.businessPhone);
    if (!producerId) return this.logger.warn({ businessPhone: this.businessPhone }, "AGENT_BUSINESS_PHONE matches no business; buyer message dropped");
    const utr = utrIn(text);
    const active = await this.d.repo.activeThreadForBuyer(producerId, from);
    // while haggling, every reply ("send 500 at 2950") is part of the deal, not a new order; our offer stands 3 days
    const haggling = active?.waitingFor === "NEGOTIATION" && this.d.clock.now().getTime() - (active.updatedAt?.getTime() ?? 0) < OFFER_VALID_MS;
    if (active && (utr || !looksLikeOrder(text) || haggling)) {
      return this.resume(active.id, utr ? { type: "buyer_paid", utr, text } : { type: "buyer_message", text });
    }
    const producer = await this.d.repos.producers.findProfile(producerId);
    const buyer = (await this.d.repo.buyerByPhone(from)) ??
      (await this.d.repo.createBuyer({ producerId, phone: from, name: `WhatsApp buyer ${from.slice(-4)}`, city: producer?.city ?? "", state: producer?.state ?? "" }));
    const threadId = `order-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    await this.d.repo.createThread({ id: threadId, producerId, buyerId: buyer.id, buyerPhone: from });
    await this.d.journal.step({ threadId, producerId }, "ORCHESTRATOR", "new WhatsApp", `${buyer.business}: "${text}" → Sales`);
    await this.run(threadId, { threadId, producerId, buyerId: buyer.id, buyerPhone: from, message: text });
  }

  private resume(threadId: string, event: AgentEvent) {
    return this.run(threadId, new Command({ resume: event }));
  }

  private async run(threadId: string, input: Parameters<OrderGraph["invoke"]>[0]) {
    const graph = await this.compiled();
    const config = { configurable: { thread_id: threadId } };
    try {
      await this.d.repo.updateThread(threadId, { status: "RUNNING" });
      await graph.invoke(input, config);
      const snap = await graph.getState(config);
      const s = snap.values as OrderStateT;
      const waiting = !s.done && snap.next.length > 0;
      await this.d.repo.updateThread(threadId, { status: waiting ? "WAITING" : "DONE", waitingFor: waiting ? s.stage : null, orderCode: s.orderCode });
    } catch (err) {
      this.logger.error({ err, threadId }, "order agents failed");
      await this.d.repo.updateThread(threadId, { status: "FAILED" }).catch(() => undefined);
      const ctx = { threadId, producerId: (await this.d.repo.threadById(threadId))?.producerId ?? "" };
      await this.d.journal.step(ctx, "ORCHESTRATOR", "failed", (err as Error).message.slice(0, 200));
    }
  }

  private compiled(): Promise<OrderGraph> {
    this.graph ??= this.makeCheckpointer().then((cp) => {
      this.checkpointer = cp;
      return buildOrderGraph(this.d, cp);
    });
    return this.graph;
  }
}

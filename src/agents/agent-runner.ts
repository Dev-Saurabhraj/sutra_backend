import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { Command, type BaseCheckpointSaver } from "@langchain/langgraph";
import type { Logger } from "../core/logger.js";
import type { EventBus } from "../events/event-bus.js";
import type { BuyerDesk, IncomingText } from "../modules/whatsapp/whatsapp.js";
import type { AgentChores } from "./agent-chores.js";
import type { AgentInboxRepository, InboundRow } from "./agent-inbox.repository.js";
import { looksLikeOrder, utrIn } from "./buyer-intake.js";
import { buildOrderGraph, type OrderGraph } from "./order-graph.js";
import type { AgentDeps, AgentEvent, OrderStateT } from "./order-state.js";
import { isAbandoned, planInbound, planThread, resumeSafely, type GraphPoint } from "./recovery.js";

/** How long a buyer's replies count as part of an open negotiation (walkText keeps our best price open as long). */
const OFFER_VALID_MS = 3 * 86_400_000;

type Outcome = "ran" | "busy";
export type RunnerOptions = {
  /** This API process, in the leases. Default: host, pid and a random part. */
  instance?: string;
  /** How long a lease holds without a heartbeat; a crashed instance's work is picked up after this. Default 60 s. */
  leaseMs?: number;
};

/**
 * Runs the agents in the background. A buyer's WhatsApp starts an order's graph; what the owner does in the app
 * (and what the buyer sends later) resumes it. Work is done one job at a time, off the request path, so the app
 * and the WhatsApp webhook answer at once and two events for one order never race.
 *
 * Nothing is lost to a crash: a buyer's message is stored before the webhook answers, each run holds a lease that a
 * heartbeat renews, and start() (then a sweep every half lease) picks up queued messages and RUNNING threads whose
 * lease ran out, so several API instances on one database never run the same order twice.
 */
export class AgentRunner implements BuyerDesk {
  private graph?: Promise<OrderGraph>;
  private queue: Promise<unknown> = Promise.resolve();
  private checkpointer?: BaseCheckpointSaver;
  private timers: NodeJS.Timeout[] = [];
  private sweepQueued = false;
  readonly instance: string;
  private readonly leaseMs: number;

  constructor(
    private readonly d: AgentDeps,
    private readonly makeCheckpointer: () => Promise<BaseCheckpointSaver>,
    private readonly businessPhone: string,
    private readonly logger: Logger,
    private readonly inbox: AgentInboxRepository,
    options: RunnerOptions = {},
    /** Housekeeping each sweep runs after recovery: missed owner actions, the advance reminder, old messages. */
    private readonly chores?: AgentChores,
  ) {
    this.instance = options.instance ?? `${hostname()}-${process.pid}-${randomBytes(3).toString("hex")}`;
    this.leaseMs = options.leaseMs ?? 60_000;
  }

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

  /** WhatsApp from someone who isn't a maker: stored before the webhook answers, then worked on in the background. */
  async receive(msg: IncomingText): Promise<void> {
    const row = await this.inbox.store({ providerId: msg.providerId ?? null, fromPhone: msg.from, text: msg.text }, this.instance, this.leaseEnd());
    if (!row) return this.logger.info({ providerId: msg.providerId }, "WhatsApp sent this message before: skipped");
    this.enqueue(() => this.settleInbound(row, () => this.onBuyerMessage(row)));
  }

  /** After the server listens: pick up what a crash cut off, keep this instance's leases alive, look again now and then. */
  start(): void {
    const beat = setInterval(() => void this.inbox.renew(this.instance, this.leaseEnd()).catch((err) => this.logger.warn({ err }, "agent lease heartbeat failed")), this.leaseMs / 3);
    const sweep = setInterval(() => this.sweep(), this.leaseMs / 2);
    beat.unref();
    sweep.unref();
    this.timers.push(beat, sweep);
    this.sweep();
  }

  /** Wait for queued work (tests and the demo CLI). */
  idle(): Promise<unknown> {
    return this.queue;
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    await this.queue;
    const cp = this.checkpointer as (BaseCheckpointSaver & { end?: () => Promise<void> }) | undefined;
    await cp?.end?.();
  }

  // ------------------------------------------------------------------ buyer messages

  private enqueue(job: () => Promise<unknown>): void {
    this.queue = this.queue.then(job).catch((err) => this.logger.error({ err }, "agent job failed"));
  }

  private forOrder(code: string, event: AgentEvent): void {
    this.enqueue(async () => {
      const t = await this.d.repo.threadByOrder(code);
      if (t?.status === "WAITING") await this.resume(t.id, event);
    });
  }

  /** Mark a stored message handled, or give it back for a later try when its order runs on another instance. */
  private async settleInbound(msg: InboundRow, work: () => Promise<Outcome>) {
    try {
      const outcome = await work();
      if (outcome === "busy") await this.inbox.release(msg.id, new Date(this.d.clock.now().getTime() + this.leaseMs / 2));
      else await this.inbox.finish(msg.id, "DONE", this.d.clock.now());
    } catch (err) {
      this.logger.error({ err, inbound: msg.id }, "buyer message failed");
      await this.inbox.finish(msg.id, "FAILED", this.d.clock.now()).catch(() => undefined);
    }
  }

  private async onBuyerMessage(msg: InboundRow): Promise<Outcome> {
    const { fromPhone: from, text } = msg;
    const producerId = await this.d.repo.producerIdByPhone(this.businessPhone);
    if (!producerId) {
      this.logger.warn({ businessPhone: this.businessPhone }, "AGENT_BUSINESS_PHONE matches no business; buyer message dropped");
      return "ran";
    }
    let active = await this.d.repo.activeThreadForBuyer(producerId, from);
    if (active?.status === "RUNNING") {
      // nothing of ours runs while a job waits in the queue, so this run was cut off (or is on another instance):
      // finish it first, never hand a buyer's reply to a graph that is not waiting for one
      if (!(await this.recoverThread(active.id))) return "busy";
      active = await this.d.repo.activeThreadForBuyer(producerId, from);
    }
    const utr = utrIn(text);
    // while haggling, every reply ("send 500 at 2950") is part of the deal, not a new order; our offer stands 3 days
    const haggling = active?.waitingFor === "NEGOTIATION" && this.d.clock.now().getTime() - (active.updatedAt?.getTime() ?? 0) < OFFER_VALID_MS;
    if (active && (utr || !looksLikeOrder(text) || haggling)) return this.resume(active.id, this.eventFor(text), msg);

    const producer = await this.d.repos.producers.findProfile(producerId);
    const buyer = (await this.d.repo.buyerByPhone(from)) ??
      (await this.d.repo.createBuyer({ producerId, phone: from, name: `WhatsApp buyer ${from.slice(-4)}`, city: producer?.city ?? "", state: producer?.state ?? "" }));
    const threadId = `order-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    await this.takeLease(threadId); // before the thread exists: a RUNNING thread with no lease is a crashed one
    await this.inbox.attach(msg.id, threadId, null);
    await this.d.repo.createThread({ id: threadId, producerId, buyerId: buyer.id, buyerPhone: from });
    await this.d.journal.step({ threadId, producerId }, "ORCHESTRATOR", "new WhatsApp", `${buyer.business}: "${text}" → Sales`);
    return this.run(threadId, { threadId, producerId, buyerId: buyer.id, buyerPhone: from, message: text });
  }

  private eventFor(text: string): AgentEvent {
    const utr = utrIn(text);
    return utr ? { type: "buyer_paid", utr, text } : { type: "buyer_message", text };
  }

  // ------------------------------------------------------------------ running a graph

  /** Give a waiting graph an event. A graph cut off mid-run is finished first; one that ended drops the event. */
  private async resume(threadId: string, event: AgentEvent, msg?: InboundRow): Promise<Outcome> {
    let point = await this.point(threadId);
    let how = resumeSafely(point);
    if (how === "continue_first") {
      if ((await this.run(threadId, null)) === "busy") return "busy";
      point = await this.point(threadId);
      how = resumeSafely(point);
    }
    if (how !== "resume") {
      this.logger.warn({ threadId, event: event.type }, "order graph is not waiting for an event: dropped");
      return "ran";
    }
    if (msg) await this.inbox.attach(msg.id, threadId, point.checkpointId);
    return this.run(threadId, new Command({ resume: event }));
  }

  /** One step of an order's graph (null input: carry on from its last checkpoint), under this instance's lease. */
  private async run(threadId: string, input: Parameters<OrderGraph["invoke"]>[0]): Promise<Outcome> {
    if (!(await this.takeLease(threadId))) {
      this.logger.warn({ threadId }, "order graph runs on another API instance: left to it");
      return "busy";
    }
    const graph = await this.compiled();
    try {
      await this.d.repo.updateThread(threadId, { status: "RUNNING" });
      await graph.invoke(input, { configurable: { thread_id: threadId } });
      await this.settleStatus(threadId);
    } catch (err) {
      this.logger.error({ err, threadId }, "order agents failed");
      await this.d.repo.updateThread(threadId, { status: "FAILED" }).catch(() => undefined);
      const ctx = { threadId, producerId: (await this.d.repo.threadById(threadId))?.producerId ?? "" };
      await this.d.journal.step(ctx, "ORCHESTRATOR", "failed", (err as Error).message.slice(0, 200));
    } finally {
      await this.inbox.dropLease(threadId, this.instance).catch(() => undefined);
    }
    return "ran";
  }

  /** Write down where the graph stands: waiting for what, or done. */
  private async settleStatus(threadId: string) {
    const snap = await (await this.compiled()).getState({ configurable: { thread_id: threadId } });
    const s = snap.values as OrderStateT;
    const waiting = !s.done && snap.next.length > 0;
    await this.d.repo.updateThread(threadId, { status: waiting ? "WAITING" : "DONE", waitingFor: waiting ? s.stage : null, orderCode: s.orderCode });
  }

  private async point(threadId: string): Promise<GraphPoint> {
    const snap = await (await this.compiled()).getState({ configurable: { thread_id: threadId } });
    return {
      checkpointId: (snap.config?.configurable?.checkpoint_id as string | undefined) ?? null,
      interrupted: snap.tasks.some((t) => t.interrupts.length > 0),
      next: snap.next.length,
    };
  }

  private takeLease(threadId: string): Promise<boolean> {
    return this.inbox.takeLease(threadId, this.instance, this.d.clock.now(), this.leaseEnd());
  }

  private leaseEnd(): Date {
    return new Date(this.d.clock.now().getTime() + this.leaseMs);
  }

  private compiled(): Promise<OrderGraph> {
    this.graph ??= this.makeCheckpointer().then((cp) => {
      this.checkpointer = cp;
      return buildOrderGraph(this.d, cp);
    });
    return this.graph;
  }

  // ------------------------------------------------------------------ after a crash

  private sweep(): void {
    if (this.sweepQueued) return;
    this.sweepQueued = true;
    this.enqueue(() => this.recover());
  }

  /** Queued messages first (oldest first, so each buyer's stay in order), then threads cut off mid-run. */
  private async recover() {
    this.sweepQueued = false;
    const now = this.d.clock.now();
    for (const msg of await this.inbox.orphanedMessages(now)) {
      if (!(await this.inbox.claimMessage(msg.id, this.instance, now, this.leaseEnd()))) continue;
      this.logger.info({ inbound: msg.id, threadId: msg.threadId }, "picking up a buyer message a restart cut off");
      await this.settleInbound(msg, () => this.recoverInbound(msg));
    }
    for (const { thread, lease } of await this.inbox.runningThreads()) {
      if (!isAbandoned(thread, lease, this.leaseMs, now)) continue;
      this.logger.info({ threadId: thread.id, orderCode: thread.orderCode }, "picking up order agents a restart cut off");
      await this.recoverThread(thread.id);
    }
    await this.chores?.run({
      withLease: async (threadId, job) => {
        if (!(await this.takeLease(threadId))) return false;
        try {
          await job();
          return true;
        } finally {
          await this.inbox.dropLease(threadId, this.instance).catch(() => undefined);
        }
      },
      resume: (threadId, event) => this.resume(threadId, event),
      state: async (threadId) => (await (await this.compiled()).getState({ configurable: { thread_id: threadId } })).values as OrderStateT,
    });
  }

  private async recoverInbound(msg: InboundRow): Promise<Outcome> {
    const thread = msg.threadId ? await this.inbox.thread(msg.threadId) : null;
    const plan = planInbound({ threadId: msg.threadId, appliedOn: msg.checkpointId }, { exists: !!thread, point: thread ? await this.point(thread.id) : null });
    switch (plan.kind) {
      case "replay":
        return this.onBuyerMessage(msg);
      case "restart_thread":
        return this.run(thread!.id, { threadId: thread!.id, producerId: thread!.producerId, buyerId: thread!.buyerId ?? undefined, buyerPhone: thread!.buyerPhone ?? msg.fromPhone, message: msg.text });
      case "resume_again":
        return this.resume(thread!.id, this.eventFor(msg.text), msg);
      case "finish_thread":
        return (await this.recoverThread(thread!.id)) ? "ran" : "busy";
    }
  }

  /** Finish a thread a crash left RUNNING; false while another live instance holds it. */
  private async recoverThread(threadId: string): Promise<boolean> {
    if (!(await this.takeLease(threadId))) return false;
    try {
      const plan = planThread(await this.point(threadId));
      if (plan.kind === "continue") await this.run(threadId, null);
      else if (plan.kind === "fail") await this.failCutThread(threadId);
      else await this.settleStatus(threadId);
      return true;
    } finally {
      await this.inbox.dropLease(threadId, this.instance).catch(() => undefined);
    }
  }

  /** Nothing was saved and there is no message to replay: stop it and tell the owner, once. */
  private async failCutThread(threadId: string) {
    const t = await this.inbox.thread(threadId);
    // a stored message still waiting for this thread will start it again: nothing to give up on yet
    if (!t || t.status !== "RUNNING" || (await this.inbox.hasQueuedFor(threadId))) return;
    await this.d.repo.updateThread(threadId, { status: "FAILED" });
    await this.d.journal.step({ threadId, producerId: t.producerId }, "ORCHESTRATOR", "failed", "API restarted mid-run");
    const who = t.buyerPhone ?? "a buyer";
    await this.d.repos.alerts.create({
      producerId: t.producerId, kind: "ORDER", ...(t.orderCode ? { route: `/order/${t.orderCode}` } : {}),
      title: `Sutra stopped on a WhatsApp order${t.orderCode ? ` (${t.orderCode})` : ""} from ${who}: please answer them yourself`,
      titleHi: `${who} के WhatsApp ऑर्डर${t.orderCode ? ` (${t.orderCode})` : ""} पर Sutra रुक गया: ख़रीदार को ख़ुद जवाब दें`,
      body: "The app restarted while the agents were working on it.",
      bodyHi: "एजेंट काम कर रहे थे तभी ऐप दोबारा शुरू हुआ।",
    });
  }
}

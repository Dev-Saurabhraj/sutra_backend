import { Prisma, type PrismaClient } from "@prisma/client";
import { REMINDED } from "./sweep-rules.js";

export type InboundRow = {
  id: string; providerId: string | null; fromPhone: string; text: string; status: string;
  threadId: string | null; checkpointId: string | null; receivedAt: Date;
};
export type ParkedOrder = {
  threadId: string; waitingFor: string | null; reminded: boolean;
  order: { code: string; status: string; updatedAt: Date; advanceStatus: string | null; advanceRequestedAt: Date | null; advancePaidAt: Date | null; advanceAmount: number | null };
};
export type RunningThread = { id: string; producerId: string; buyerId: string | null; buyerPhone: string | null; orderCode: string | null; updatedAt: Date };

/**
 * The agents' durable inbox (buyers' WhatsApps, stored before the webhook answers) and the leases that say which API
 * instance runs which order graph. Prisma only here (RULES A1.1).
 */
export class AgentInboxRepository {
  constructor(private readonly db: PrismaClient) {}

  /** Store a buyer's message, claimed by this instance. null when WhatsApp sent the same message id before. */
  async store(msg: { providerId: string | null; fromPhone: string; text: string }, instance: string, leaseUntil: Date): Promise<InboundRow | null> {
    try {
      return await this.db.inboundMessage.create({ data: { ...msg, claimedBy: instance, leaseUntil } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return null; // a retry
      throw err;
    }
  }

  /** The message is about to go to this thread, on top of this checkpoint (null: a new order). */
  attach(id: string, threadId: string, checkpointId: string | null) {
    return this.db.inboundMessage.update({ where: { id }, data: { threadId, checkpointId } });
  }

  finish(id: string, status: "DONE" | "FAILED", now: Date) {
    return this.db.inboundMessage.update({ where: { id }, data: { status, handledAt: now, leaseUntil: null } });
  }

  /** Give a claimed message back for a later try (its thread is busy on another instance). */
  release(id: string, retryAt: Date) {
    return this.db.inboundMessage.update({ where: { id }, data: { claimedBy: null, leaseUntil: retryAt } });
  }

  async hasQueuedFor(threadId: string): Promise<boolean> {
    return (await this.db.inboundMessage.count({ where: { threadId, status: "QUEUED" } })) > 0;
  }

  /** Queued messages nobody is working on (their lease ran out), oldest first. */
  orphanedMessages(now: Date, limit = 50): Promise<InboundRow[]> {
    return this.db.inboundMessage.findMany({
      where: { status: "QUEUED", OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }, orderBy: { receivedAt: "asc" }, take: limit,
    });
  }

  /** Take an orphaned message over; false when another instance was quicker. */
  async claimMessage(id: string, instance: string, now: Date, leaseUntil: Date): Promise<boolean> {
    const { count } = await this.db.inboundMessage.updateMany({
      where: { id, status: "QUEUED", OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }, data: { claimedBy: instance, leaseUntil },
    });
    return count === 1;
  }

  /** Take (or renew) a thread's lease; false while another instance holds it. */
  async takeLease(threadId: string, instance: string, now: Date, leaseUntil: Date): Promise<boolean> {
    const { count } = await this.db.agentLease.updateMany({
      where: { threadId, OR: [{ instance }, { leaseUntil: { lte: now } }] }, data: { instance, leaseUntil },
    });
    if (count === 1) return true;
    try {
      await this.db.agentLease.create({ data: { threadId, instance, leaseUntil } });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false; // held elsewhere
      throw err;
    }
  }

  dropLease(threadId: string, instance: string) {
    return this.db.agentLease.deleteMany({ where: { threadId, instance } });
  }

  /** Heartbeat: everything this instance holds stays its own for another lease time. */
  async renew(instance: string, leaseUntil: Date): Promise<void> {
    await this.db.$transaction([
      this.db.agentLease.updateMany({ where: { instance }, data: { leaseUntil } }),
      this.db.inboundMessage.updateMany({ where: { claimedBy: instance, status: "QUEUED" }, data: { leaseUntil } }),
    ]);
  }

  /** Every RUNNING thread with its lease, if any: the runner decides which were cut off. */
  async runningThreads(): Promise<{ thread: RunningThread; lease: { instance: string; leaseUntil: Date } | null }[]> {
    const running = await this.db.agentThread.findMany({
      where: { status: "RUNNING" }, select: { id: true, producerId: true, buyerId: true, buyerPhone: true, orderCode: true, updatedAt: true },
    });
    if (!running.length) return [];
    const leases = await this.db.agentLease.findMany({ where: { threadId: { in: running.map((t) => t.id) } } });
    return running.map((thread) => ({ thread, lease: leases.find((l) => l.threadId === thread.id) ?? null }));
  }

  /** The order's thread row, for a replay. */
  thread(id: string): Promise<RunningThread & { status: string } | null> {
    return this.db.agentThread.findUnique({
      where: { id }, select: { id: true, producerId: true, buyerId: true, buyerPhone: true, orderCode: true, updatedAt: true, status: true },
    });
  }

  /**
   * Threads parked at the owner's decision or the advance, with their order: the sweep checks for an owner action the
   * graph missed and for an advance to remind about. `reminded`: the order's one reminder already went out.
   */
  async parkedOrders(onlyThread?: string): Promise<ParkedOrder[]> {
    const threads = await this.db.agentThread.findMany({
      where: { status: "WAITING", waitingFor: { in: ["OWNER_DECISION", "ADVANCE"] }, orderCode: { not: null }, ...(onlyThread ? { id: onlyThread } : {}) },
      select: { id: true, producerId: true, waitingFor: true, orderCode: true },
    });
    if (!threads.length) return [];
    const orders = await this.db.order.findMany({
      where: { code: { in: threads.map((t) => t.orderCode!) } },
      select: { code: true, producerId: true, status: true, updatedAt: true, advanceStatus: true, advanceRequestedAt: true, advancePaidAt: true, advanceAmount: true },
    });
    const reminded = new Set((await this.db.agentStep.findMany({
      where: { threadId: { in: threads.map((t) => t.id) }, action: REMINDED }, select: { threadId: true },
    })).map((r) => r.threadId));
    return threads.flatMap((t) => {
      const o = orders.find((x) => x.code === t.orderCode && x.producerId === t.producerId);
      return o ? [{
        threadId: t.id, waitingFor: t.waitingFor, reminded: reminded.has(t.id),
        order: { ...o, advanceAmount: o.advanceAmount === null ? null : Number(o.advanceAmount) },
      }] : [];
    });
  }

  /** Handled buyer messages older than the keep limit (DPDP: kept no longer than needed). */
  async purgeHandled(before: Date): Promise<number> {
    const { count } = await this.db.inboundMessage.deleteMany({ where: { status: { in: ["DONE", "FAILED"] }, receivedAt: { lt: before } } });
    return count;
  }
}

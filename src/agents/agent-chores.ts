import type { Clock } from "../shared/time.js";
import type { Logger } from "../core/logger.js";
import type { AdvanceReminder } from "./advance-reminder.js";
import type { AgentInboxRepository, ParkedOrder } from "./agent-inbox.repository.js";
import type { AgentEvent, OrderStateT } from "./order-state.js";
import { advanceReminderDue, DAY_MS, inboundPurgeBefore, missedOwnerEvent } from "./sweep-rules.js";

/** What the runner lends the chores: its lease, its way of resuming a graph, and a graph's current state. */
export type RunnerHooks = {
  /** Run `job` holding the thread's lease; false (and nothing run) while another instance holds it. */
  withLease(threadId: string, job: () => Promise<void>): Promise<boolean>;
  resume(threadId: string, event: AgentEvent): Promise<unknown>;
  state(threadId: string): Promise<OrderStateT>;
};

export type ChoreOptions = {
  /** How long an asked advance waits before the one reminder. Default 2 days. */
  remindMs?: number;
  /** How old an owner's change must be before the sweep treats its event as lost. Default 2 minutes. */
  graceMs?: number;
};

/**
 * The agents' housekeeping, run by every sweep after crash recovery: catch up with owner actions the graphs missed,
 * send the one advance reminder an order may get, and drop handled buyer messages past the keep limit.
 * Each order is re-read under its lease, so several API instances never act on one order twice.
 */
export class AgentChores {
  private readonly remindMs: number;
  private readonly graceMs: number;

  constructor(
    private readonly inbox: AgentInboxRepository,
    private readonly reminder: AdvanceReminder,
    private readonly clock: Clock,
    private readonly logger: Logger,
    options: ChoreOptions = {},
  ) {
    this.remindMs = options.remindMs ?? 2 * DAY_MS;
    this.graceMs = options.graceMs ?? 120_000;
  }

  async run(hooks: RunnerHooks): Promise<void> {
    for (const parked of await this.inbox.parkedOrders()) {
      if (this.needsWork(parked)) await hooks.withLease(parked.threadId, () => this.handle(parked.threadId, hooks));
    }
    const purged = await this.inbox.purgeHandled(inboundPurgeBefore(this.clock.now()));
    if (purged) this.logger.info({ purged }, "old buyer messages removed (kept 90 days)");
  }

  private needsWork(p: ParkedOrder): boolean {
    const now = this.clock.now();
    return !!missedOwnerEvent(p.waitingFor, p.order, now, this.graceMs) ||
      (p.waitingFor === "ADVANCE" && advanceReminderDue(p.order, p.reminded, now, this.remindMs));
  }

  /** Under the lease: read the order again (another instance may have just acted), then do what is still needed. */
  private async handle(threadId: string, hooks: RunnerHooks) {
    const [p] = await this.inbox.parkedOrders(threadId);
    if (!p) return;
    const now = this.clock.now();
    const missed = missedOwnerEvent(p.waitingFor, p.order, now, this.graceMs);
    if (missed) {
      this.logger.info({ threadId, orderCode: p.order.code, event: missed.type }, "owner action the agents missed: catching up");
      await hooks.resume(threadId, missed);
      return;
    }
    if (p.waitingFor === "ADVANCE" && advanceReminderDue(p.order, p.reminded, now, this.remindMs)) {
      await this.reminder.remind(await hooks.state(threadId), p.order.advanceAmount ?? 0, p.order.advanceRequestedAt!);
    }
  }
}

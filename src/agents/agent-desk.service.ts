import type { Clock } from "../shared/time.js";
import { DESK_STEPS, deskView, focusThread, type DeskOrder, type DeskStep, type DeskThread, type DeskView } from "./desk-view.js";

/** The reads the desk needs: a small interface so tests pass a fake (RULES A2). */
export interface DeskSource {
  deskThreads(producerId: string): Promise<DeskThread[]>;
  lastStepByAgent(producerId: string): Promise<Partial<Record<string, { action: string; at: Date }>>>;
  orderSteps(producerId: string, orderCode: string, take: number): Promise<DeskStep[]>;
  deskOrder(producerId: string, code: string): Promise<DeskOrder | null>;
}

/**
 * AG3: the agents at work, for the owner's home page. Read-only over the journal, so it works whether or not this
 * API instance runs the agents itself.
 */
export class AgentDeskService {
  constructor(
    private readonly source: DeskSource,
    private readonly clock: Clock,
  ) {}

  async view(producerId: string): Promise<DeskView> {
    const [threads, lastByAgent] = await Promise.all([this.source.deskThreads(producerId), this.source.lastStepByAgent(producerId)]);
    const focus = focusThread(threads);
    // a step fetches a few extra rows, so dropping the "noted" ones still leaves a full list
    const [focusOrder, focusSteps] = focus
      ? await Promise.all([this.source.deskOrder(producerId, focus.orderCode), this.source.orderSteps(producerId, focus.orderCode, DESK_STEPS * 2)])
      : [null, []];
    return deskView({ threads, lastByAgent, focusOrder, focusSteps, now: this.clock.now() });
  }
}

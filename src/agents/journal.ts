import type { Logger } from "../core/logger.js";
import type { AgentName, AgentRepository } from "./agent.repository.js";

/**
 * Every step an agent takes is written down: the CLI streams it during the demo, and it is the audit trail of
 * what was done automatically and who (which model, or rules) decided it.
 */
export class AgentJournal {
  constructor(
    private readonly repo: AgentRepository,
    private readonly logger: Logger,
  ) {}

  async step(ctx: { threadId: string; producerId: string }, agent: AgentName, action: string, detail: string, brain?: string | null): Promise<void> {
    try {
      await this.repo.addStep({ ...ctx, agent, action, detail, brain });
    } catch (err) {
      // the journal must never stop the work it describes
      this.logger.warn({ err, agent, action }, "agent journal write failed");
    }
    this.logger.debug({ thread: ctx.threadId, agent, action }, detail);
  }
}

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { Logger } from "../core/logger.js";
import { CLAUDE_MODEL } from "../ai/claude-voice-parser.js";
import type { AgentBrain, BrainTask, Thought } from "./brain.js";

/** Claude with structured output: the answer always matches the schema, or the call returns null. */
export class ClaudeBrain implements AgentBrain {
  readonly name = "claude";
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    private readonly logger: Logger,
  ) {
    this.client = new Anthropic({ apiKey, timeout: 30_000, maxRetries: 1 });
  }

  async json<T>(task: BrainTask<T>): Promise<Thought<T> | null> {
    try {
      const res = await this.client.beta.messages.parse({
        model: CLAUDE_MODEL,
        max_tokens: 4000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "low", format: betaZodOutputFormat(task.schema) },
        system: task.system,
        messages: [{ role: "user", content: [{ type: "text", text: task.prompt }] }],
      });
      if (res.stop_reason === "refusal" || !res.parsed_output) return null;
      return { value: res.parsed_output as T, by: `ai:${res.model}` };
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) this.logger.warn("agent brain rate limited; using rules");
      else if (err instanceof Anthropic.APIError) this.logger.warn({ status: err.status }, "agent brain API error; using rules");
      else this.logger.warn({ err }, "agent brain failed; using rules");
      return null;
    }
  }
}

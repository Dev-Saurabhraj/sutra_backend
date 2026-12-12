import { keyhopper, providersFromEnv, type Gateway } from "keyhopper";
import { z } from "zod";
import type { Logger } from "../core/logger.js";
import { parseJsonAnswer, type AgentBrain, type BrainTask, type Thought } from "./brain.js";

/**
 * keyhopper: the team's own gateway over free-tier keys (GROQ_API_KEYS, GEMINI_API_KEYS, …). When one key is
 * rate-limited it moves to the next key, model or provider. Asks for JSON and validates it here.
 */
export class KeyhopperBrain implements AgentBrain {
  readonly name = "keyhopper";

  constructor(
    private readonly ai: Gateway,
    private readonly logger: Logger,
  ) {}

  /** Null when no keys are set in the environment, so the container can leave it out of the chain. */
  static fromEnv(env: NodeJS.ProcessEnv, logger: Logger): KeyhopperBrain | null {
    const providers = providersFromEnv(env);
    if (!providers.length) return null;
    return new KeyhopperBrain(keyhopper({ providers, loadEnv: false, timeoutMs: 20_000, maxWaitMs: 5_000, warnings: false }), logger);
  }

  async json<T>(task: BrainTask<T>): Promise<Thought<T> | null> {
    try {
      const shape = JSON.stringify(z.toJSONSchema(task.schema));
      const res = await this.ai.chat({
        messages: [
          { role: "system", content: `${task.system}\nReply with ONE JSON object only, no prose. It must match this JSON schema: ${shape}` },
          { role: "user", content: task.prompt },
        ],
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: 800,
      });
      const value = parseJsonAnswer(res.choices[0]?.message.content, task.schema);
      if (!value) {
        this.logger.warn({ provider: res._gateway.provider }, "keyhopper answer did not match the schema; trying the next brain");
        return null;
      }
      return { value, by: `ai:${res._gateway.provider}/${res._gateway.model}` };
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, "keyhopper failed; trying the next brain");
      return null;
    }
  }
}

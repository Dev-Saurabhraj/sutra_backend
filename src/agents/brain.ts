import { z } from "zod";

/** One structured question for a model: the answer must parse against the schema or it is thrown away. */
export type BrainTask<T> = { system: string; prompt: string; schema: z.ZodType<T> };

/** What a model answered, and who answered it ("ai:groq/llama-…", "ai:claude-opus-5-5"), for the audit trail (RULES C7). */
export type Thought<T> = { value: T; by: string };

/**
 * Strategy: something that can think. Liskov rule from RULES A2: return null on any failure, never throw,
 * so every agent can fall back to its rules and the demo never dead-ends (RULES B3).
 */
export interface AgentBrain {
  readonly name: string;
  json<T>(task: BrainTask<T>): Promise<Thought<T> | null>;
}

/** Chain: free keys (keyhopper) first, then Claude, then nothing (the agent's rules decide). */
export class ChainBrain implements AgentBrain {
  readonly name: string;

  constructor(private readonly brains: AgentBrain[]) {
    this.name = brains.length ? brains.map((b) => b.name).join(" → ") + " → rules" : "rules";
  }

  async json<T>(task: BrainTask<T>): Promise<Thought<T> | null> {
    for (const brain of this.brains) {
      const answer = await brain.json(task);
      if (answer) return answer;
    }
    return null;
  }
}

/** No model configured: every agent uses its rules. */
export const rulesOnly: AgentBrain = { name: "rules", json: async () => null };

/** Models wrap JSON in prose or code fences; take the first {...} block and validate it. */
export function parseJsonAnswer<T>(text: string | null | undefined, schema: z.ZodType<T>): T | null {
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

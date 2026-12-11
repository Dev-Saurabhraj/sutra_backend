import { keyhopper, providersFromEnv, type Gateway } from "keyhopper";
import { z } from "zod";
import { parseJsonAnswer } from "../agents/brain.js";

/**
 * Free-tier models (Groq, Gemini, …) through keyhopper, for the app's own AI steps (voice notes, translation),
 * the same keys the order agents use (GROQ_API_KEYS, GROQ_MODELS, …). Null when no keys are set.
 */
export function gatewayFromEnv(env: NodeJS.ProcessEnv): Gateway | null {
  const providers = providersFromEnv(env);
  if (!providers.length) return null;
  return keyhopper({ providers, loadEnv: false, timeoutMs: 15_000, maxWaitMs: 4_000, warnings: false });
}

/** The smallest piece of the gateway the parsers use, so tests can stand in for it. */
export type ChatGateway = Pick<Gateway, "chat">;

/** Ask for one JSON object matching `schema`. Null on any failure or a reply that doesn't match. Never throws. */
export async function askJson<T>(
  ai: ChatGateway,
  req: { system: string; user: string; schema: z.ZodType<T>; maxTokens: number },
): Promise<{ value: T; by: string } | null> {
  const shape = JSON.stringify(z.toJSONSchema(req.schema));
  const res = await ai.chat({
    messages: [
      { role: "system", content: `${req.system}\nReply with ONE JSON object only, no prose. It must match this JSON schema: ${shape}` },
      { role: "user", content: req.user },
    ],
    response_format: { type: "json_object" },
    temperature: 0,
    max_tokens: req.maxTokens,
  });
  const value = parseJsonAnswer(res.choices[0]?.message.content, req.schema);
  return value ? { value, by: `ai:${res._gateway.provider}/${res._gateway.model}` } : null;
}

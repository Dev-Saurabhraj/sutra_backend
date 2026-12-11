import type { Logger } from "../core/logger.js";
import { askJson, type ChatGateway } from "./keyhopper-gateway.js";
import { translateSystem, TranslationSchema, type Lang, type Translator } from "./translator.js";

/** A free-tier model (Groq first, through keyhopper) translates. Null on any failure: the original is shown as is. */
export class GroqTranslator implements Translator {
  constructor(
    private readonly ai: ChatGateway,
    private readonly logger: Logger,
  ) {}

  async translate(text: string, to: Lang): Promise<string | null> {
    try {
      const res = await askJson(this.ai, { system: translateSystem(to), user: text, schema: TranslationSchema, maxTokens: 1500 });
      const out = res?.value.text.trim();
      return out ? out : null;
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, "translation: model call failed");
      return null;
    }
  }
}

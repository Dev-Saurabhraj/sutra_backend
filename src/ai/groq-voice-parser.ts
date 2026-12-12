import type { Logger } from "../core/logger.js";
import { voicePrompt, VOICE_SYSTEM } from "./claude-voice-parser.js";
import { askJson, type ChatGateway } from "./keyhopper-gateway.js";
import { VoiceParseSchema, type VoiceContext, type VoiceParse, type VoiceParser } from "./voice-parser.js";

/**
 * A free-tier model (Groq first, through keyhopper) reads the voice note with the same instructions Claude gets.
 * Any failure returns null so the chain falls back to the rules; the handlers still check every id it returns.
 */
export class GroqVoiceParser implements VoiceParser {
  constructor(
    private readonly ai: ChatGateway,
    private readonly logger: Logger,
  ) {}

  async parse(transcript: string, ctx: VoiceContext): Promise<VoiceParse | null> {
    try {
      const res = await askJson(this.ai, { system: VOICE_SYSTEM, user: voicePrompt(transcript, ctx), schema: VoiceParseSchema, maxTokens: 1500 });
      if (!res) {
        this.logger.warn("voice note: model answer did not match the schema; using rules");
        return null;
      }
      return { ...res.value, parser: res.by };
    } catch (err) {
      this.logger.warn({ err: (err as Error).message }, "voice note: model call failed; using rules");
      return null;
    }
  }
}

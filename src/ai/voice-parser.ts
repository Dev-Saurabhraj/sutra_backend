import { z } from "zod";

export const VOICE_ACTION_KINDS = ["PRODUCE", "SALE", "PURCHASE", "PAYMENT_RECEIVED", "PAYMENT_MADE", "WAGE_PAID", "EXPENSE"] as const;
export type VoiceActionKind = (typeof VOICE_ACTION_KINDS)[number];

export const VoiceActionSchema = z.object({
  kind: z.enum(VOICE_ACTION_KINDS),
  productId: z.string().describe("for PRODUCE/SALE: id from the product list, else empty"),
  materialId: z.string().describe("for PURCHASE: id from the material list, else empty"),
  qty: z.number().describe("units or material quantity; 0 for payments"),
  amount: z.number().describe("rupees for payments; 0 otherwise"),
  party: z.string().describe("buyer, supplier or city mentioned; for WAGE_PAID the worker's name exactly as in the worker list; for EXPENSE one of RENT, ELECTRICITY, TRANSPORT, REPAIR, PACKING, PHONE, INTEREST, OTHER; empty if none"),
  guessed: z
    .boolean()
    .describe("for PRODUCE/SALE/PURCHASE: true when the speaker did not clearly name the item and you picked the likeliest one (the owner will be asked); false when it was named, earlier in the same note, or is a learned name; false for money actions"),
  itemWords: z.string().describe("for PRODUCE/SALE/PURCHASE: the words the speaker used for the item, exactly as said (e.g. 'lal wali', 'saree'); empty if none"),
});
export type VoiceAction = z.infer<typeof VoiceActionSchema>;

/** Drafts saved before `guessed` / `itemWords` existed still read back. */
export const StoredVoiceActionSchema = VoiceActionSchema.extend({
  guessed: z.boolean().default(false),
  itemWords: z.string().default(""),
});

/** Actions whose item (product or material) the owner can pick. */
export const ITEM_FIELD: Partial<Record<VoiceActionKind, "productId" | "materialId">> = {
  PRODUCE: "productId",
  SALE: "productId",
  PURCHASE: "materialId",
};

/** A name this business taught Sutra: "lal wali" means this product (AL1). */
export type LearnedName = { kind: "PRODUCT" | "MATERIAL"; phrase: string; heard: string; targetId: string };

export const VoiceParseSchema = z.object({
  actions: z.array(VoiceActionSchema),
  replyHi: z.string().describe("one short confirmation sentence in simple Hindi (Devanagari) of what was recorded"),
});

export type VoiceContext = {
  products: { id: string; name: string; nameHi: string }[];
  materials: { id: string; name: string; nameHi: string; unit: string }[];
  /** Karigars, so "Salim ko 2000 diye" is a wage payment, not a supplier payment. */
  workers?: { id: string; name: string }[];
  /** Names the owner taught by correcting earlier notes. They win over any guess. */
  learned?: LearnedName[];
};

export type VoiceParse = z.infer<typeof VoiceParseSchema> & {
  /** Who understood it, for the audit trail: "ai:<model>" or "rules". */
  parser: string;
};

/** Strategy: turn a spoken business note into bookkeeping actions. Returns null when it can't. Never throws. */
export interface VoiceParser {
  parse(transcript: string, ctx: VoiceContext): Promise<VoiceParse | null>;
}

/** Chain of responsibility: try each parser in order until one understands the note. */
export class FallbackVoiceParser implements VoiceParser {
  constructor(private readonly chain: VoiceParser[]) {}

  async parse(transcript: string, ctx: VoiceContext): Promise<VoiceParse | null> {
    for (const parser of this.chain) {
      const result = await parser.parse(transcript, ctx);
      if (result && result.actions.length > 0) return result;
    }
    return null;
  }
}

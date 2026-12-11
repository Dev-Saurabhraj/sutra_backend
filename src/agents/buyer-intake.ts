// Sales agent's reading of a buyer's WhatsApp message: which product, how many, by when.
// Pure functions (RULES A1.2): the rules path works with no model at all, and checks whatever a model answered.
import { z } from "zod";
import { firstNumber, isNumberWord } from "../shared/text/number-words.js";
import { containsPhrase, phraseKey, soundKey, soundsAlike, wordsOf } from "../shared/text/phrase.js";
import { addDays, DAY_MS } from "../shared/time.js";
import type { BrainTask } from "./brain.js";
import type { CatalogItem } from "./agent.repository.js";

export type OrderAsk = { productId: string; qty: number; wantedBy: string };

export const DEFAULT_LEAD_DAYS = 21;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const UTR = /\b\d{12}\b/;

/** A 12-digit UPI transaction reference (UTR) in the message, if any. */
export function utrIn(text: string): string | null {
  return text.match(UTR)?.[0] ?? null;
}

/** "need / chahiye / order / bhejo" plus a number: a new order, not a question about an old one. */
export function looksLikeOrder(text: string): boolean {
  const t = text.toLowerCase();
  if (utrIn(t)) return false;
  return /\b(need|want|order|require|send|supply|chahiye|chaiye|bhejo|bhejiye|banao|quote)\b|चाहिए|भेज/.test(t) && /\d|sau|hazaar|हज़ार|सौ/.test(t);
}

/** The date the buyer named ("by 30 Dec", "28/12", "in 20 days", "2 hafte"), or the default lead time. */
export function wantedDate(text: string, now: Date): Date {
  const t = text.toLowerCase();
  const day = (d: number, m: number) => {
    let at = new Date(Date.UTC(now.getUTCFullYear(), m, d));
    if (at.getTime() < now.getTime() - DAY_MS) at = new Date(Date.UTC(now.getUTCFullYear() + 1, m, d));
    return at;
  };
  const named = t.match(/(\d{1,2})(?:st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/);
  if (named) return day(Number(named[1]), MONTHS.indexOf(named[2]!));
  const monthFirst = t.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*(\d{1,2})\b/);
  if (monthFirst) return day(Number(monthFirst[2]), MONTHS.indexOf(monthFirst[1]!));
  const slash = t.match(/\b(\d{1,2})[/-](\d{1,2})\b/);
  if (slash && Number(slash[2]) >= 1 && Number(slash[2]) <= 12) return day(Number(slash[1]), Number(slash[2]) - 1);
  const days = t.match(/(\d{1,3})\s*(days?|din|दिन)/);
  if (days) return addDays(now, Number(days[1]));
  const weeks = t.match(/(\d{1,2})\s*(weeks?|hafte|hafta|हफ़्ते|हफ्ते)/);
  if (weeks) return addDays(now, 7 * Number(weeks[1]));
  return addDays(now, DEFAULT_LEAD_DAYS);
}

/** Words that say nothing about which product: order verbs, counting words, months. */
const FILLER = new Set([
  "need", "want", "order", "require", "send", "supply", "please", "pls", "the", "and", "for", "with", "by",
  "pieces", "piece", "pcs", "nos", "chahiye", "chaiye", "bhejo", "bhejiye", "banao", "quote", "urgent",
  "चाहिए", "भेजो", "भेजिए", "पीस", ...MONTHS,
]);

/** Sound keys of the words that could name a product: "sarees" and "साड़ी" both give "sri". */
function keysOf(text: string): string[] {
  const keys = new Set<string>();
  for (const w of wordsOf(text)) {
    if (w.length < 3 || /\d/.test(w) || FILLER.has(w) || isNumberWord(w)) continue;
    const k = soundKey(w);
    if (k) keys.add(k);
    // English plurals: "sarees" (drop s), "boxes" (drop es); both tried, the sound match decides.
    for (const single of [w.replace(/s$/, ""), w.replace(/es$/, "")]) if (single !== w && single.length >= 3) keys.add(soundKey(single));
  }
  return [...keys];
}

/** How well the message names this item: its distinct words heard (by sound), plus half for its whole category. */
function scoreItem(said: string[], saidKey: string, item: CatalogItem): number {
  const own = new Set(keysOf(`${item.name} ${item.nameHi} ${item.category}`));
  let score = 0;
  for (const k of own) if (said.some((s) => soundsAlike(s, k))) score++;
  return score > 0 && containsPhrase(saidKey, phraseKey(item.category)) ? score + 0.5 : score;
}

/**
 * The catalog items the message names best. One item when the message settles it; several when it is a tie
 * ("chanderi saree" with two sarees), so Sales can ask "which one?"; none when nothing is named.
 */
export function productCandidates(text: string, catalog: CatalogItem[]): CatalogItem[] {
  if (catalog.length === 1) return [catalog[0]!];
  const said = keysOf(text);
  const saidKey = phraseKey(text.replace(/([a-z]{2})s\b/gi, "$1"));
  const scored = catalog.map((item) => ({ item, score: scoreItem(said, saidKey, item) })).filter((s) => s.score > 0);
  const top = Math.max(0, ...scored.map((s) => s.score));
  return scored.filter((s) => s.score === top).map((s) => s.item);
}

/** The one catalog item the message names; null when it names none, or more than one equally well. */
export function matchProduct(text: string, catalog: CatalogItem[]): CatalogItem | null {
  const found = productCandidates(text, catalog);
  return found.length === 1 ? found[0]! : null;
}

/** Quantity: the first number once dates and phone or UPI numbers are taken out. */
export function askedQty(text: string): number {
  const cleaned = text
    .toLowerCase()
    .replace(/\d{10,}/g, " ")
    .replace(/(\d{1,2})(st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/g, " ")
    .replace(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, " ")
    .replace(/(\d{1,3})\s*(days?|din|दिन|weeks?|hafte|hafta)/g, " ")
    .replace(/(₹|rs\.?|inr|@)\s*[\d,]+/g, " ");
  return Math.round(firstNumber(cleaned.replace(/(\d),(\d)/g, "$1$2")));
}

/** Rules only: enough for "Need 500 cotton sarees by 30 Dec". Null when the product or quantity is missing. */
export function readOrderRules(text: string, catalog: CatalogItem[], now: Date): OrderAsk | null {
  const product = matchProduct(text, catalog);
  const qty = askedQty(text);
  if (!product || qty <= 0) return null;
  return { productId: product.id, qty, wantedBy: wantedDate(text, now).toISOString().slice(0, 10) };
}

export const OrderAskSchema = z.object({
  isOrder: z.boolean(),
  productId: z.string().nullable(),
  qty: z.number().int().nullable(),
  wantedBy: z.string().nullable().describe("YYYY-MM-DD, or null if the buyer named no date"),
});
export type OrderAskAnswer = z.infer<typeof OrderAskSchema>;

export function orderAskTask(text: string, catalog: CatalogItem[], now: Date): BrainTask<OrderAskAnswer> {
  const list = catalog.map((c) => `- ${c.id}: ${c.name} / ${c.nameHi} (${c.category}, ₹${c.price} each)`).join("\n");
  return {
    schema: OrderAskSchema,
    system:
      "You are the sales desk of an Indian manufacturer. Read a buyer's WhatsApp message (English, Hindi or Hinglish) " +
      "and say whether it asks for goods, which product from the list it means, how many pieces, and by which date. " +
      "Use only product ids from the list. Never invent a quantity or a date: use null when it is not said.",
    prompt: `Today is ${now.toISOString().slice(0, 10)}.\nProducts:\n${list}\n\nBuyer's message: "${text}"`,
  };
}

/** Trust the model only where it agrees with the catalog; fill any gap from the rules. */
export function mergeAsk(ai: OrderAskAnswer | null, text: string, catalog: CatalogItem[], now: Date): OrderAsk | null {
  const rules = readOrderRules(text, catalog, now);
  if (!ai || !ai.isOrder) return rules;
  const productId = catalog.some((c) => c.id === ai.productId) ? ai.productId! : rules?.productId;
  const qty = ai.qty && ai.qty > 0 ? ai.qty : rules?.qty;
  const date = ai.wantedBy && !Number.isNaN(Date.parse(ai.wantedBy)) && Date.parse(ai.wantedBy) > now.getTime() - DAY_MS ? ai.wantedBy.slice(0, 10) : rules?.wantedBy;
  if (!productId || !qty) return null;
  return { productId, qty, wantedBy: date ?? wantedDate(text, now).toISOString().slice(0, 10) };
}

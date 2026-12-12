// AG2 Deal desk: a bulk order the unit can't fill alone, at a price the buyer haggles over.
// Pure functions only (RULES A1.2): no database, no clock, no model calls. Every number the buyer sees comes
// from here, never from a model; a model only helps read the buyer's reply (and mergeReply checks it).
//
// CONTRACT (agreed with the graph in order-graph.ts; don't change names or shapes):
//   buildOptions → the delivery/price options for one order
//   openingMove  → what to do with the buyer's first message (their target price, if any)
//   readBuyerReply / buyerReplyTask / mergeReply → what the buyer's later reply means
//   nextMove     → accept, counter (with concession schedule) or walk away
//   offerText / dealText / walkText → the WhatsApp wording (English to the buyer, Hindi for the owner's chat)
import { z } from "zod";
import { THIN_MARGIN } from "../engine/pricing.js";
import { inr, round2 } from "../shared/money.js";
import { wordsOf } from "../shared/text/phrase.js";
import { shortDate } from "../shared/time.js";
import type { BrainTask } from "./brain.js";
import { MAX_RATE, MIN_RATE, mentionsNumber, numberMentions } from "./buyer-intake.js";

/** Walk-away margin: never agree a price whose margin share is below this (same line as "thin" in the app). */
export const MIN_MARGIN = THIN_MARGIN;
/** Rounds of offers we make: opening ask, a step down, then "best and final" at the floor. */
export const MAX_ROUNDS = 3;

/** Round a rupee price per piece up to the next ₹10. */
export const ceil10 = (n: number): number => Math.ceil(round2(n) / 10) * 10; // round2 first: 2709 / 0.9 is 3010.0000000000005

export type OptionKey = "OWN_ON_TIME" | "WITH_CLUSTER" | "OWN_LATER";

/** Who makes how many, by when, and what one piece costs us from them. */
export type Source = {
  who: "OWN" | "PARTNER";
  producerId: string;
  productId: string;
  maker: string; // business name
  qty: number;
  unitCost: number; // OWN: our cost per piece; PARTNER: the partner's rate per piece (what we pay them)
  by: string; // ISO date these pieces are ready
};

export type DealOption = {
  key: OptionKey;
  sources: Source[]; // sums to the order qty
  deliverBy: string; // ISO date: when ALL pieces are ready (max of sources' by)
  onTime: number; // pieces ready on or before the buyer's wanted date
  unitCost: number; // blended cost per piece across sources, round2
  floor: number; // lowest price per piece we may agree: ceil10(unitCost / (1 - MIN_MARGIN))
  ask: number; // opening price per piece: max(listRate, floor) for own-only options; max(listRate, ceil10(floor * 1.03)) with partners
};

export type PartnerCapacity = { producerId: string; productId: string; maker: string; capacity: number; rate: number };

export type OptionsInput = {
  qty: number;
  wantedBy: string; // ISO date the buyer asked for
  listRate: number; // our catalog price per piece
  ownUnitCost: number; // our cost per piece (recipe at latest rates + piece wages)
  ownProducerId: string;
  ownProductId: string;
  ownMaker: string;
  ownByWanted: number; // pieces our own looms can have ready by wantedBy (after other orders)
  ownFullDate: string | null; // ISO date our own looms finish ALL qty (null: can't say)
  partners: PartnerCapacity[]; // cluster makers of the same category, capacity by wantedBy (not us)
  restDate: string | null; // ISO date our own looms finish what remains after own-by-date + partners (null if nothing remains or unknown)
};

/**
 * The options to put to the buyer.
 * - ownByWanted ≥ qty → exactly one option, OWN_ON_TIME (all own, by wantedBy).
 * - Otherwise WITH_CLUSTER, when any partner has capacity > 0: own takes min(ownByWanted, qty) by wantedBy,
 *   partners fill the gap by wantedBy cheapest rate first (ties: larger capacity first), and anything still
 *   left is made by our own looms by restDate (skip WITH_CLUSTER if something is left and restDate is null).
 *   Partners with assigned 0 are left out of sources.
 * - Otherwise also OWN_LATER when ownFullDate is known: all qty from own looms, deliverBy ownFullDate.
 * Order of the result: OWN_ON_TIME | WITH_CLUSTER, then OWN_LATER. Empty array only if nothing is possible.
 */
export function buildOptions(input: OptionsInput): DealOption[] {
  const { qty, wantedBy } = input;
  if (!(qty > 0)) return [];
  const own = (n: number, by: string): Source => ({
    who: "OWN",
    producerId: input.ownProducerId,
    productId: input.ownProductId,
    maker: input.ownMaker,
    qty: n,
    unitCost: input.ownUnitCost,
    by,
  });
  const ownNow = Math.max(0, Math.min(input.ownByWanted, qty));
  if (ownNow >= qty) return [makeOption("OWN_ON_TIME", [own(qty, wantedBy)], input)];

  const out: DealOption[] = [];
  const partners = input.partners
    .filter((p) => p.capacity > 0)
    .sort((a, b) => a.rate - b.rate || b.capacity - a.capacity);
  if (partners.length) {
    const sources: Source[] = ownNow > 0 ? [own(ownNow, wantedBy)] : [];
    let gap = qty - ownNow;
    for (const p of partners) {
      const take = Math.min(p.capacity, gap);
      if (take <= 0) continue;
      sources.push({ who: "PARTNER", producerId: p.producerId, productId: p.productId, maker: p.maker, qty: take, unitCost: p.rate, by: wantedBy });
      gap -= take;
    }
    if (gap > 0 && input.restDate) sources.push(own(gap, input.restDate));
    if (gap <= 0 || input.restDate) out.push(makeOption("WITH_CLUSTER", sources, input));
  }
  if (input.ownFullDate) {
    // All from our own looms; what they have ready by the wanted date is still shown as ready then.
    const early = Date.parse(input.ownFullDate) > Date.parse(wantedBy) ? ownNow : qty;
    const sources = early > 0 && early < qty ? [own(early, wantedBy), own(qty - early, input.ownFullDate)] : [own(qty, input.ownFullDate)];
    out.push(makeOption("OWN_LATER", sources, input));
  }
  return out;
}

const time = (iso: string): number => Date.parse(iso);

function makeOption(key: OptionKey, sources: Source[], input: OptionsInput): DealOption {
  const qty = sources.reduce((a, x) => a + x.qty, 0);
  const deliverBy = sources.reduce((a, x) => (time(x.by) > time(a) ? x.by : a), sources[0]!.by);
  const onTime = sources.filter((x) => time(x.by) <= time(input.wantedBy)).reduce((a, x) => a + x.qty, 0);
  const unitCost = round2(sources.reduce((a, x) => a + x.qty * x.unitCost, 0) / qty);
  const floor = ceil10(unitCost / (1 - MIN_MARGIN));
  const withPartners = sources.some((x) => x.who === "PARTNER");
  const ask = withPartners ? Math.max(input.listRate, ceil10(floor * 1.03)) : Math.max(input.listRate, floor);
  return { key, sources, deliverBy, onTime, unitCost, floor, ask };
}

/** The option that delivers everything first (ties: the earlier one in the list). */
function earliest(options: DealOption[]): DealOption | null {
  return options.reduce<DealOption | null>((a, o) => (!a || time(o.deliverBy) < time(a.deliverBy) ? o : a), null);
}

/** Where the haggling stands. `offers` = our current price per piece for each option still on the table. */
export type Negotiation = {
  round: number; // 1 after the opening offer; at most MAX_ROUNDS
  offers: Partial<Record<OptionKey, number>>;
  buyerLast: number | null; // the buyer's last named price per piece
  status: "OPEN" | "AGREED" | "WALKED";
  agreed: { key: OptionKey; price: number } | null;
};

/** Our price for an option at a round: round 1 = ask, round 2 = ceil10(floor + (ask - floor) / 2), round 3+ = floor. */
export function concession(option: DealOption, round: number): number {
  if (round <= 1) return option.ask;
  if (round === 2) return Math.min(option.ask, ceil10(option.floor + (option.ask - option.floor) / 2));
  return option.floor;
}

export type BuyerReply = {
  intent: "ACCEPT" | "COUNTER" | "REJECT" | "QUESTION";
  price: number | null; // price per piece the buyer named, if any
  option: OptionKey | null; // which option they mean, if they said
};

export type Move =
  | { kind: "ACCEPT"; key: OptionKey; price: number }
  | { kind: "COUNTER"; negotiation: Negotiation; final: boolean }
  | { kind: "WALK"; key: OptionKey; best: number }
  | { kind: "NONE" }; // no haggling needed: one option on time, and no target price (or target ≥ ask) → owner decides at ask

/**
 * The buyer's first message. target = price per piece they named, or null.
 * - options is exactly [OWN_ON_TIME] and (target null or target ≥ ask) → NONE: no haggling; the order goes to the owner
 *   as before (the graph keeps the catalog rate).
 * - options empty → NONE.
 * - target ≥ concession(option, 2) for some option → ACCEPT that option at target (choose the option with the earliest deliverBy among those).
 * - otherwise → COUNTER round 1 with every option at its ask (final: false).
 */
export function openingMove(target: number | null, options: DealOption[]): Move {
  if (!options.length) return { kind: "NONE" };
  const only = options.length === 1 && options[0]!.key === "OWN_ON_TIME" ? options[0]! : null;
  if (only && (target === null || target >= only.ask)) return { kind: "NONE" };
  if (target !== null) {
    const fine = earliest(options.filter((o) => target >= concession(o, 2)));
    if (fine) return { kind: "ACCEPT", key: fine.key, price: target };
  }
  const offers: Partial<Record<OptionKey, number>> = {};
  for (const o of options) offers[o.key] = concession(o, 1);
  return { kind: "COUNTER", negotiation: { round: 1, offers, buyerLast: target, status: "OPEN", agreed: null }, final: false };
}

/**
 * The buyer replied during the haggling.
 * - REJECT → WALK (key: the option with the earliest deliverBy, best: its floor).
 * - ACCEPT with no price → ACCEPT the named option (or, if none named, the only option / the earliest-delivery option) at our current offer.
 * - a price P (COUNTER, or ACCEPT with a price) → the option = the named one, else the option whose current offer is closest above P
 *   (smallest offer - P with offer ≥ P; if P is above all offers, the earliest-delivery option).
 *     P ≥ that option's current offer → ACCEPT at P.
 *     P ≥ concession(option, round + 1) → ACCEPT at P (better than what we'd counter with anyway).
 *     round ≥ MAX_ROUNDS (we already said "final") → WALK with best = floor.
 *     otherwise → COUNTER: round + 1, every option's offer = max(concession(option, round + 1), P) (never below the buyer's own
 *       price), buyerLast = P, final = (round + 1 === MAX_ROUNDS).
 * - QUESTION, or COUNTER with no price → COUNTER that repeats the current negotiation unchanged (final: round ≥ MAX_ROUNDS).
 */
export function nextMove(n: Negotiation, reply: BuyerReply, options: DealOption[]): Move {
  if (!options.length) return { kind: "NONE" };
  const named = reply.option ? (options.find((o) => o.key === reply.option) ?? null) : null;
  const repeat = (): Move => ({ kind: "COUNTER", negotiation: n, final: n.round >= MAX_ROUNDS });
  const offerOf = (o: DealOption) => n.offers[o.key] ?? concession(o, n.round);

  if (reply.intent === "REJECT") {
    const o = earliest(options)!;
    return { kind: "WALK", key: o.key, best: o.floor };
  }
  const p = reply.price;
  if (p === null) {
    if (reply.intent !== "ACCEPT") return repeat();
    const o = named ?? (options.length === 1 ? options[0]! : earliest(options)!);
    return { kind: "ACCEPT", key: o.key, price: offerOf(o) };
  }
  // A price: which option it is aimed at.
  let o = named;
  if (!o) {
    const above = options.filter((x) => offerOf(x) >= p).sort((a, b) => offerOf(a) - p - (offerOf(b) - p));
    o = above[0] ?? earliest(options)!;
  }
  if (p >= offerOf(o)) return { kind: "ACCEPT", key: o.key, price: p };
  if (p >= concession(o, n.round + 1)) return { kind: "ACCEPT", key: o.key, price: p };
  if (n.round >= MAX_ROUNDS) return { kind: "WALK", key: o.key, best: o.floor };
  const round = n.round + 1;
  const offers: Partial<Record<OptionKey, number>> = {};
  // never undercut the buyer: an option we would sell below their own price is offered at their price
  for (const x of options) offers[x.key] = Math.max(concession(x, round), p);
  return { kind: "COUNTER", negotiation: { round, offers, buyerLast: p, status: "OPEN", agreed: null }, final: round === MAX_ROUNDS };
}

/**
 * Rules reading of a reply (English, Hindi, Hinglish).
 * ACCEPT: ok, okay, done, deal, agreed, confirm, go ahead, fine, theek hai, thik hai, chalega, haan, ha, ji, pakka, ठीक, चलेगा, हाँ, पक्का.
 * REJECT: no, not interested, cancel, too costly/expensive (with no price), nahi, mat, rehne do, नहीं, रहने दो.
 * price: a per-piece rupee number in 100..1,000,000 ("2950", "₹2,950", "rs 2950", "2950/pc", "@2950"); ignore 12-digit UTRs,
 *   10-digit phones, dates ("30 Dec", "30/12") and quantities followed by pcs/pieces/saree words when another number is the price.
 * option: "fast", "on time", "by the date", "all by", "cluster", "jaldi" → WITH_CLUSTER (or OWN_ON_TIME if that's the option on the table);
 *         "later", "slow", "cheaper", "baad me", "der" → OWN_LATER; "option 1"/"first"/"1st" → options[0]; "option 2"/"second" → options[1].
 * intent when a price is named without accept/reject words: COUNTER. No price, no accept/reject words: QUESTION.
 */
export function readBuyerReply(text: string, options: DealOption[]): BuyerReply {
  const words = wordsOf(text);
  const said = ` ${words.join(" ")} `;
  const has = (list: string[]) => list.some((w) => said.includes(` ${w} `));

  const { mentions } = numberMentions(text);
  const prices = mentions.filter((m) => !m.qty && m.value >= MIN_RATE && m.value <= MAX_RATE);
  const price = (prices.find((m) => m.marked) ?? prices[0])?.value ?? null;

  const calm = said.replace(/ no (problem|issue|issues|tension) /g, " ok ");
  const saidIn = (list: string[]) => list.some((w) => calm.includes(` ${w} `));
  const accept = saidIn(ACCEPT_WORDS);
  const reject = saidIn(REJECT_WORDS);
  let intent: BuyerReply["intent"];
  if (price !== null) intent = accept && !reject ? "ACCEPT" : "COUNTER";
  else if (reject) intent = "REJECT";
  else if (accept) intent = "ACCEPT";
  else intent = "QUESTION";

  const onTable = (k: OptionKey) => (options.some((o) => o.key === k) ? k : null);
  let option: OptionKey | null = null;
  if (has(["option 1", "first", "1st", "pehla", "pehle wala", "pahla"])) option = options[0]?.key ?? null;
  else if (has(["option 2", "second", "2nd", "doosra", "dusra", "dusre wala"])) option = options[1]?.key ?? null;
  else if (has(FAST_WORDS)) option = onTable("OWN_ON_TIME") ?? onTable("WITH_CLUSTER");
  else if (has(LATER_WORDS)) option = onTable("OWN_LATER");
  return { intent, price, option };
}

const ACCEPT_WORDS = [
  "ok", "okay", "okk", "done", "deal", "agreed", "agree", "confirm", "confirmed", "go ahead", "fine", "yes",
  "theek hai", "thik hai", "chalega", "haan", "han", "ha", "ji", "pakka", "ठीक", "चलेगा", "हाँ", "हां", "पक्का",
];
const REJECT_WORDS = [
  "no", "not interested", "cancel", "too costly", "too expensive", "nahi", "nahin", "nai", "mat", "rehne do", "rehne dijiye",
  "नहीं", "नही", "रहने दो",
];
const FAST_WORDS = ["fast", "on time", "by the date", "all by", "cluster", "jaldi", "जल्दी", "समय पर"];
const LATER_WORDS = ["later", "slow", "cheaper", "baad me", "baad mein", "der", "बाद में", "देर"];

export const BuyerReplySchema = z.object({
  intent: z.enum(["ACCEPT", "COUNTER", "REJECT", "QUESTION"]),
  price: z.number().nullable().describe("price per piece in rupees the buyer named, or null"),
  option: z.enum(["OWN_ON_TIME", "WITH_CLUSTER", "OWN_LATER"]).nullable().describe("which offered option they mean, or null"),
});

/** The model's version of readBuyerReply: the options and our current offers are in the prompt. */
export function buyerReplyTask(text: string, options: DealOption[], n: Negotiation): BrainTask<BuyerReply> {
  const lines = options.map((o, i) => {
    const offer = n.offers[o.key];
    return `${i + 1}) ${o.key}: ${o.onTime} of ${o.sources.reduce((a, x) => a + x.qty, 0)} pieces by the wanted date, all by ${o.deliverBy.slice(0, 10)}` +
      (offer !== undefined ? `, our current offer ₹${offer} per piece` : "");
  });
  return {
    schema: BuyerReplySchema,
    system:
      "You read a buyer's WhatsApp reply (English, Hindi or Hinglish) during price haggling for a bulk order. " +
      "intent: ACCEPT if they agree, REJECT if they walk away, COUNTER if they name another price, QUESTION otherwise. " +
      "price: the price per piece in rupees they named (not a quantity, date, phone number or payment reference), or null. " +
      "option: which of the offered options they mean (by its key), or null if they did not say. Never invent a price.",
    prompt: `Options on the table (round ${n.round}${n.buyerLast !== null ? `, buyer last said ₹${n.buyerLast}` : ""}):\n${lines.join("\n")}\n\nBuyer's reply: "${text}"`,
  };
}

/** Trust the model where it is consistent with the text: option must be on the table; a price must also appear in the text as digits. Else rules. */
export function mergeReply(ai: BuyerReply | null, text: string, options: DealOption[]): BuyerReply {
  const rules = readBuyerReply(text, options);
  if (!ai) return rules;
  const option = ai.option && options.some((o) => o.key === ai.option) ? ai.option : rules.option;
  const price = ai.price !== null && mentionsNumber(text, ai.price) ? ai.price : rules.price;
  // A counter needs a price; without one the rules decide what the reply was.
  const intent = ai.intent === "COUNTER" && price === null ? rules.intent : ai.intent;
  return { intent, price, option };
}

export type DealContext = { code: string; qty: number; product: string; productHi: string; wantedBy: string; buyer: string };

const day = (iso: string, lang: "en" | "hi" = "en") => shortDate(new Date(iso), lang);
const totalQty = (o: DealOption) => o.sources.reduce((a, x) => a + x.qty, 0);
const partnerCount = (o: DealOption) => new Set(o.sources.filter((x) => x.who === "PARTNER").map((x) => x.producerId)).size;

/** "All 500 by 30 Dec" or "282 by 30 Dec, remaining 218 by 10 Feb", plus who makes them. */
function whenText(o: DealOption, wantedBy: string): string {
  const qty = totalQty(o);
  const split = o.onTime >= qty || o.onTime <= 0 ? `all ${qty} by ${day(o.deliverBy)}` : `${o.onTime} by ${day(wantedBy)}, remaining ${qty - o.onTime} by ${day(o.deliverBy)}`;
  const k = partnerCount(o);
  if (k === 1) return `${split} (1 partner maker from our cluster joins in)`;
  return k > 1 ? `${split} (${k} partner makers from our cluster join in)` : `${split}, made in our own unit`;
}

const priceLine = (price: number, qty: number) => `${inr(price)}/pc, total ${inr(price * qty)}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const HI_LABEL: Record<OptionKey, string> = { OWN_ON_TIME: "अपने करघे, समय पर", WITH_CLUSTER: "क्लस्टर साथियों के साथ", OWN_LATER: "सिर्फ़ अपने करघे" };

/**
 * The offer as WhatsApp text: en to the buyer (one numbered line per option: qty split, delivery date(s), ₹/pc and total,
 * a short why for WITH_CLUSTER e.g. "6 partner weavers in our Chanderi cluster join in"; "best and final" when final),
 * hi: a short Hindi line for the owner's chat ("🤖 Sutra ने मोलभाव किया: …"). Dates like "30 Dec". Money with ₹ and Indian commas.
 */
export function offerText(n: Negotiation, options: DealOption[], ctx: DealContext, final: boolean): { en: string; hi: string } {
  const shown = options.filter((o) => n.offers[o.key] !== undefined);
  const lines = shown.map((o, i) => `${i + 1}) ${cap(whenText(o, ctx.wantedBy))}: ${priceLine(n.offers[o.key]!, ctx.qty)}`);
  const head =
    n.round <= 1
      ? `Namaste ${ctx.buyer} 🙏 Thank you for your order: ${ctx.qty} × ${ctx.product}, wanted by ${day(ctx.wantedBy)}.`
      : `Thank you, ${ctx.buyer}. Our revised offer for ${ctx.qty} × ${ctx.product}:`;
  const atTheirs = n.buyerLast !== null && shown.some((o) => n.offers[o.key]! <= n.buyerLast!);
  const below =
    n.buyerLast === null
      ? "Here is what we can offer:"
      : atTheirs
        ? `${inr(n.buyerLast)}/pc works only with the later delivery. Here is what we can offer:`
        : `We can't do ${inr(n.buyerLast)}/pc on this order, but here is what we can offer:`;
  const tail = [
    final ? "This is our best and final price." : null,
    shown.length > 1 ? `Reply ${shown.map((_, i) => i + 1).join(" or ")} to choose, or send your price. Order ${ctx.code}.` : `Reply OK to confirm, or send your price. Order ${ctx.code}.`,
  ].filter(Boolean);
  const en = [head, below, ...lines, ...tail].join("\n");
  const hiOffers = shown.map((o) => `${HI_LABEL[o.key]} (${day(o.deliverBy, "hi")} तक) ${inr(n.offers[o.key]!)}/पीस`).join("; ");
  const hi =
    `🤖 Sutra ने मोलभाव किया: ${ctx.buyer}, ${ctx.qty} ${ctx.productHi}। ` +
    (n.buyerLast !== null ? `खरीदार ने ${inr(n.buyerLast)}/पीस कहा। ` : "") +
    `हमारा ऑफ़र (राउंड ${n.round}): ${hiOffers}` +
    (final ? " — आख़िरी दाम।" : "।");
  return { en, hi };
}

/** Agreed: en to the buyer ("Deal ✅ …"), hi for the owner's chat (buyer's first ask vs agreed price, margin %). */
export function dealText(option: DealOption, price: number, ctx: DealContext, buyerFirst: number | null): { en: string; hi: string; marginPct: number } {
  const marginPct = price > 0 ? Math.round(((price - option.unitCost) / price) * 1000) / 10 : 0;
  const en = [
    `Deal ✅ ${ctx.qty} × ${ctx.product} at ${priceLine(price, ctx.qty)}.`,
    `Delivery: ${whenText(option, ctx.wantedBy)}.`,
    `Order ${ctx.code}. Thank you, ${ctx.buyer} 🙏`,
  ].join("\n");
  const k = partnerCount(option);
  const hi =
    `🤖 सौदा पक्का ✅ ${ctx.buyer}: ${ctx.qty} ${ctx.productHi} ${inr(price)}/पीस, कुल ${inr(price * ctx.qty)}। ` +
    (buyerFirst !== null ? `खरीदार ने शुरू में ${inr(buyerFirst)}/पीस कहा था। ` : "") +
    `मार्जिन ${marginPct}%। डिलीवरी ${day(option.deliverBy, "hi")} तक` +
    (k > 0 ? `, ${k} क्लस्टर साथी जुड़ेंगे।` : "।");
  return { en, hi, marginPct };
}

/** Walked away politely: en to the buyer (our best price stays open 3 days), hi for the owner. */
export function walkText(option: DealOption, best: number, ctx: DealContext, buyerLast: number | null): { en: string; hi: string } {
  const en = [
    `We understand, ${ctx.buyer}.` + (buyerLast !== null ? ` We can't go down to ${inr(buyerLast)}/pc on this order.` : ""),
    `Our best price for ${ctx.qty} × ${ctx.product} is ${priceLine(best, ctx.qty)}; ${whenText(option, ctx.wantedBy)}.`,
    `This price stays open for 3 days: reply OK anytime to confirm. Order ${ctx.code}.`,
  ].join("\n");
  const hi =
    `🤖 Sutra: ${ctx.buyer} से सौदा नहीं बना। ` +
    (buyerLast !== null ? `उन्होंने ${inr(buyerLast)}/पीस कहा; ` : "") +
    `हमारा सबसे कम दाम ${inr(best)}/पीस (3 दिन खुला)।`;
  return { en, hi };
}

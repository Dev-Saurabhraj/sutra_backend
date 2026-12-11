// Offline parser for common Hindi / Hinglish phrasing, e.g. "aaj 6 saree bani, 4 Jaipur bheji".
// Ported from thread/src/lib/ai.ts (fallbackVoice) and made industry-neutral.
//
// V1: number words ("do hazaar", "dedh sau"), names matched by sound across scripts ("सलीम" = Salim), names the
// owner taught (AL1), purchases, and no silent guessing: an item that was not named is marked `guessed` so the
// owner is asked.
import { firstNumber, isNumberWord } from "../shared/text/number-words.js";
import { asciiDigits, containsPhrase, phraseKey, soundKey, soundsAlike, wordsOf } from "../shared/text/phrase.js";
import type { LearnedName, VoiceAction, VoiceContext, VoiceParse, VoiceParser } from "./voice-parser.js";

const set = (...words: string[]) => new Set(words.map((w) => w.normalize("NFC")));

const PRODUCE = set("bani", "bane", "bana", "banayi", "banaye", "banaya", "banai", "banayin", "taiyaar", "tayyar", "tayaar", "taiyar",
  "बनी", "बने", "बना", "बनाई", "बनाए", "बनाये", "बनीं", "बनाया", "तैयार", "made", "produced");
const SALE = set("bheji", "bheje", "bheja", "bechi", "beche", "becha", "biki", "bike", "bika",
  "भेजी", "भेजे", "भेजा", "भेजीं", "बेची", "बेचे", "बेचा", "बिकी", "बिके", "बिका", "sold", "sent", "dispatched");
const PURCHASE = set("aaya", "aayi", "aaye", "aya", "ayi", "aye", "aai", "kharida", "kharidi", "kharide", "khareeda", "khareedi",
  "mangaya", "mangwaya", "mangaye", "आया", "आई", "आए", "आये", "आयी", "ख़रीदा", "खरीदा", "खरीदी", "ख़रीदी", "खरीदे", "मंगाया", "मँगाया", "मंगवाया",
  "bought", "purchased");
const PAY_IN = set("mile", "mila", "mili", "मिले", "मिला", "मिली", "received");
const PAY_OUT = set("diye", "diya", "di", "दिए", "दिये", "दिया", "दी", "paid", "bhara", "bhare", "भरा", "भरे");
const SPENT = set("kharcha", "kharch", "ख़र्च", "खर्च", "ख़र्चा", "खर्चा");
const MONEY = set("rs", "rupay", "rupaye", "rupees", "rupee", "rupya", "रुपये", "रुपए", "रुपया", "paise", "paisa", "पैसे", "पैसा");
/** Words that are never an item's name. */
const NOT_ITEM = set(
  "aaj", "kal", "parso", "abhi", "ko", "ka", "ki", "ke", "se", "ne", "me", "mein", "par", "pe", "hai", "hain", "tha", "the", "thi",
  "gaye", "gayi", "gaya", "ho", "hua", "hui", "hue", "aur", "bhi", "total", "maal", "saman", "samaan",
  "आज", "कल", "अभी", "को", "का", "की", "के", "से", "ने", "में", "पर", "है", "हैं", "था", "थे", "थी", "गए", "गई", "गया", "गये", "हुआ", "हुई", "हुए", "और", "भी", "माल", "सामान",
  "kilo", "kg", "kgs", "gram", "gm", "meter", "mtr", "metre", "piece", "pcs", "pc", "nag", "than", "dozen", "darjan", "bundle", "gaddi", "packet",
  "किलो", "ग्राम", "मीटर", "पीस", "नग", "थान", "दर्जन", "गड्डी",
);

/** Cost heads people name when they pay for running the place ("bijli ka 1200 diya"). */
const EXPENSE_WORDS: [RegExp, string][] = [
  [/(kiraya|kiraye|किराया|किराए|rent)/, "RENT"],
  [/(bijli|बिजली|light bill|electricity)/, "ELECTRICITY"],
  [/(bhada|bhaada|भाड़ा|भाडा|gaadi|गाड़ी|transport|freight|courier|parcel)/, "TRANSPORT"],
  [/(marammat|मरम्मत|repair|mistri)/, "REPAIR"],
  [/(packing|पैकिंग|dibbe|डिब्बे|polythene)/, "PACKING"],
  [/(recharge|रिचार्ज|internet|phone bill)/, "PHONE"],
  [/(byaj|byaaj|ब्याज|interest|kist|किस्त)/, "INTEREST"],
];
const expenseIn = (part: string) => EXPENSE_WORDS.find(([re]) => re.test(part))?.[1];

const EN_CITIES = ["jaipur", "bengaluru", "bangalore", "mumbai", "delhi", "indore", "pune", "bhopal", "surat", "lucknow", "kolkata", "chennai", "hyderabad"];
const HI_CITIES: Record<string, string> = {
  जयपुर: "Jaipur", बेंगलुरु: "Bengaluru", मुंबई: "Mumbai", दिल्ली: "Delhi", इंदौर: "Indore",
  पुणे: "Pune", भोपाल: "Bhopal", सूरत: "Surat", लखनऊ: "Lucknow", कोलकाता: "Kolkata",
};
const CITY_WORDS = set(...EN_CITIES, ...Object.keys(HI_CITIES));

export class RuleVoiceParser implements VoiceParser {
  async parse(transcript: string, ctx: VoiceContext): Promise<VoiceParse | null> {
    const actions = parseActions(transcript, ctx);
    if (!actions.length) return null;
    return { actions, replyHi: replyHi(actions, ctx), parser: "rules" };
  }
}

const any = (tokens: string[], words: Set<string>) => tokens.some((t) => words.has(t));

const money = (kind: VoiceAction["kind"], amount: number, party: string): VoiceAction => ({
  kind, productId: "", materialId: "", qty: 0, amount, party, guessed: false, itemWords: "",
});

export function parseActions(transcript: string, ctx: VoiceContext): VoiceAction[] {
  const text = asciiDigits(transcript).normalize("NFC").toLowerCase();
  const actions: VoiceAction[] = [];
  // an item named earlier in the note carries forward: "6 saree bani, 4 Jaipur bheji"
  let lastProduct = "";
  let lastMaterial = "";
  for (const part of text.split(/,|और|\baur\b|\bthen\b|।/)) {
    const tokens = wordsOf(part);
    const qty = firstNumber(part);
    if (!qty) continue;
    const party = cityIn(part);
    const isMoney = any(tokens, MONEY) || part.includes("₹");
    if (any(tokens, PAY_IN) && isMoney) {
      actions.push(money("PAYMENT_RECEIVED", qty, party));
      continue;
    }
    const paidOut = any(tokens, PAY_OUT);
    const cost = paidOut || any(tokens, SPENT) ? expenseIn(part) : undefined;
    if (cost) {
      actions.push(money("EXPENSE", qty, cost));
      continue;
    }
    if (paidOut) {
      // "Salim ko 2000 diye": a karigar named → wages (no "rupees" needed: a name plus "diye" is clear enough)
      const worker = workerIn(tokens, ctx);
      if (worker) {
        actions.push(money("WAGE_PAID", qty, worker.name));
        continue;
      }
      if (isMoney) {
        actions.push(money("PAYMENT_MADE", qty, party));
        continue;
      }
    }

    const kind = any(tokens, PRODUCE) ? "PRODUCE" : any(tokens, SALE) ? "SALE" : any(tokens, PURCHASE) ? "PURCHASE" : null;
    if (!kind) continue;
    const itemWords = itemWordsOf(tokens);
    if (kind === "PURCHASE") {
      const m = pickItem(part, itemWords, ctx.materials, "MATERIAL", ctx.learned, lastMaterial);
      if (!m) continue;
      if (!m.guessed) lastMaterial = m.id;
      actions.push({ kind, productId: "", materialId: m.id, qty, amount: 0, party, guessed: m.guessed, itemWords });
    } else {
      const p = pickItem(part, itemWords, ctx.products, "PRODUCT", ctx.learned, lastProduct);
      if (!p) continue;
      if (!p.guessed) lastProduct = p.id;
      actions.push({ kind, productId: p.id, materialId: "", qty, amount: 0, party: kind === "SALE" ? party : "", guessed: p.guessed, itemWords });
    }
  }
  return actions;
}

/** What the speaker called the item: the words left after numbers, verbs, places and filler are taken out. */
function itemWordsOf(tokens: string[]): string {
  return tokens
    .filter((t) => !isNumberWord(t) && !NOT_ITEM.has(t) && !MONEY.has(t) && !CITY_WORDS.has(t))
    .filter((t) => !PRODUCE.has(t) && !SALE.has(t) && !PURCHASE.has(t) && !PAY_IN.has(t) && !PAY_OUT.has(t))
    .join(" ");
}

type Item = { id: string; name: string; nameHi: string };

/**
 * Which item the fragment means, in order of trust: a name the owner taught → the item's own name → the item named
 * earlier in this note → the only item there is. Otherwise the likeliest is returned with `guessed`, so the owner
 * is asked; a tie between two items is a guess too.
 */
export function pickItem(
  part: string, itemWords: string, items: Item[], kind: LearnedName["kind"], learned: LearnedName[] = [], carried = "",
): { id: string; guessed: boolean } | null {
  if (!items.length) return null;
  const ids = new Set(items.map((i) => i.id));
  const partKey = phraseKey(part);
  const taught = learned
    .filter((l) => l.kind === kind && ids.has(l.targetId) && containsPhrase(partKey, l.phrase))
    .sort((a, b) => b.phrase.length - a.phrase.length)[0];
  if (taught) return { id: taught.targetId, guessed: false };

  const said = keysOf(itemWords);
  if (said.length) {
    const scored = items
      .map((item) => {
        const own = keysOf(`${item.name} ${item.nameHi}`);
        return { id: item.id, score: said.filter((s) => own.some((o) => soundsAlike(s, o))).length };
      })
      .sort((a, b) => b.score - a.score);
    const [best, next] = scored;
    if (best && best.score > 0) return { id: best.id, guessed: next !== undefined && next.score === best.score };
  }
  if (carried && ids.has(carried)) return { id: carried, guessed: false };
  if (items.length === 1) return { id: items[0]!.id, guessed: false };
  return { id: items[0]!.id, guessed: true };
}

/** "dupatte" → "dupatt", "sarees" → "saree": tolerate plural endings. */
const stem = (w: string) => w.replace(/(e|on|en|s|ें|े|ों|ियाँ|ियां)$/u, "");

/** Sound keys of the meaningful words in a phrase, plain and without plural endings. */
function keysOf(phrase: string): string[] {
  const words = wordsOf(phrase).filter((w) => w.length >= 3 && !isNumberWord(w));
  return [...new Set(words.flatMap((w) => [soundKey(w), soundKey(stem(w))]).filter((k) => k.length >= 2))];
}

/** A worker named in this fragment ("salim ko 2000 diye", "सलीम को 2000 दिए"), matched by sound. */
function workerIn(tokens: string[], ctx: VoiceContext) {
  const said = tokens.filter((t) => t.length >= 3 && !isNumberWord(t)).map(soundKey);
  const firstKey = (name: string) => soundKey(name.replace(/^(mohd\.?|md\.?)\s*/i, "").split(/\s+/)[0] ?? "");
  const workers = (ctx.workers ?? []).map((w) => ({ w, key: firstKey(w.name) })).filter((x) => x.key.length >= 3);
  const exact = workers.filter((x) => said.includes(x.key));
  if (exact.length === 1) return exact[0]!.w;
  const close = workers.filter((x) => said.some((s) => soundsAlike(s, x.key)));
  return close.length === 1 ? close[0]!.w : undefined;
}

function cityIn(part: string): string {
  const en = EN_CITIES.find((c) => new RegExp(`\\b${c}\\b`).test(part));
  if (en) return en.charAt(0).toUpperCase() + en.slice(1);
  const hi = Object.keys(HI_CITIES).find((c) => part.includes(c));
  return hi ? (HI_CITIES[hi] ?? "") : "";
}

function replyHi(actions: VoiceAction[], ctx: VoiceContext): string {
  const parts = actions.map((a) => {
    const name = ctx.products.find((p) => p.id === a.productId)?.nameHi ?? "";
    switch (a.kind) {
      case "PRODUCE":
        return `${a.qty} ${name} बनीं`;
      case "SALE":
        return `${a.qty} ${name} ${a.party ? a.party + " " : ""}भेजीं`;
      case "PAYMENT_RECEIVED":
        return `₹${a.amount} मिले`;
      case "PAYMENT_MADE":
        return `₹${a.amount} दिए`;
      case "PURCHASE": {
        const m = ctx.materials.find((x) => x.id === a.materialId);
        return m ? `${a.qty} ${m.unit} ${m.nameHi} आया` : `${a.qty} माल आया`;
      }
      case "EXPENSE":
        return `₹${a.amount} ख़र्च`;
      case "WAGE_PAID":
        return `${a.party} को ₹${a.amount} मज़दूरी दी`;
    }
  });
  return `ठीक है, लिख लिया: ${parts.join(", ")}।`;
}

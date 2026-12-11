// Turns the text of a bill photo (read on the phone, no AI) into a Bill. Pure functions, so every rule is tested.
//
// Indian supplier bills differ in layout but carry the same facts: a seller name at the top, a GSTIN,
// "Invoice No." and a date, item rows (qty × rate = amount), tax rows (CGST/SGST or IGST) and a grand total.
// Rows arrive as the phone saw them: cells of one row joined by " | ", rows by new lines.
import { gstinChecksum, validateGstin } from "../../shared/gst/gstin.js";
import { stateForCode } from "../../shared/gst/states.js";
import { round2 } from "../../shared/money.js";
import { asciiDigits, toLatin } from "../../shared/text/phrase.js";
import { istDate } from "../labour/wages.js";
import type { Bill, BillRead, BillReader, MaterialHint, ReadInput } from "./bill-reader.js";

/** Reads the text the phone recognised in the photo (no AI). Last before the demo samples in the chain. */
export class TextBillReader implements BillReader {
  constructor(private readonly now: () => Date) {}

  async read(input: ReadInput, materials: MaterialHint[]): Promise<BillRead | null> {
    if (!input.text?.trim()) return null;
    const bill = parseBillText(input.text, {
      materials, ownGstin: input.ownGstin ?? null, producerState: input.producerState,
      today: istDate(this.now()).toISOString().slice(0, 10),
    });
    return bill ? { bill, parser: "phone" } : null;
  }
}

export type TextParseContext = {
  materials: MaterialHint[];
  /** The buyer's own GSTIN, so it is never mistaken for the supplier's. */
  ownGstin: string | null;
  producerState: string;
  /** Today as YYYY-MM-DD (IST): used when no date can be read. */
  today: string;
};

const TOLERANCE = 2; // rupees

/** Words in a cell: Latin (3+ letters) or Devanagari (kachcha bills are often written in Hindi). */
const WORDY = /[a-z]{3,}|[ऀ-ॿ]{2,}/i;

// ── tokens ─────────────────────────────────────────────────────────────────

type Token = { raw: string; num: number | null; pct: boolean };

const NUM = /^\(?-?(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d+)?\)?$/;

function tokens(row: string): Token[] {
  const spaced = row
    .replace(/[|\t]/g, " ")
    .replace(/(?:₹|\brs\.?|\binr\b)\s*/gi, " ") // currency marks
    .replace(/(\d)\/-/g, "$1") // 1,200/-
    .replace(/(\d)(kgs?|mtrs?|pcs|ltrs?|gms?|nos)\b/gi, "$1 $2"); // 4kg → 4 kg
  const out = spaced
    .split(/\s+/)
    .filter(Boolean)
    .map((raw) => {
      const t = raw.replace(/[:;]$/, "");
      const pct = /%$/.test(t);
      const body = t.replace(/%$/, "");
      return { raw: t, num: NUM.test(body) ? Number(body.replace(/[(),]/g, "")) : null, pct };
    });
  // "2.5 %": a rate printed with a space before the sign
  out.forEach((t, i) => {
    if (out[i + 1]?.raw === "%") t.pct = true;
  });
  return out;
}

const money = (ts: Token[]) => ts.filter((t) => t.num !== null && !t.pct).map((t) => t.num!);

// ── GSTIN ──────────────────────────────────────────────────────────────────

const TO_DIGIT: Record<string, string> = { O: "0", D: "0", Q: "0", U: "0", I: "1", L: "1", J: "1", Z: "2", S: "5", B: "8", G: "6", T: "7", A: "4" };
const TO_LETTER: Record<string, string> = { "0": "O", "1": "I", "2": "Z", "5": "S", "8": "B", "6": "G", "7": "T", "4": "A" };
// GSTIN layout: 2 digits (state), PAN (5 letters, 4 digits, 1 letter), entity [1-9A-Z], "Z", check character.
const SHAPE = "DDLLLLLDDDDLEZC";

/** Undo the usual OCR look-alike slips (O↔0, I↔1, S↔5 …) where the GSTIN layout says which one it must be. */
export function repairGstin(window: string): string | null {
  if (window.length !== 15) return null;
  let out = "";
  for (let i = 0; i < 15; i++) {
    const c = window[i]!;
    const want = SHAPE[i]!;
    if (want === "D") out += /\d/.test(c) ? c : TO_DIGIT[c] ?? "?";
    else if (want === "L") out += /[A-Z]/.test(c) ? c : TO_LETTER[c] ?? "?";
    else if (want === "Z") out += c === "Z" || c === "2" ? "Z" : "?";
    else if (want === "E") out += c === "0" ? "O" : c; // entity is 1-9 or a letter, never 0
    else out += c;
  }
  if (out.includes("?") || !stateForCode(out.slice(0, 2))) return null;
  return out;
}

function gstinsIn(row: string): { gstin: string; valid: boolean }[] {
  const flat = row.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const found: { gstin: string; valid: boolean }[] = [];
  for (let i = 0; i + 15 <= flat.length; i++) {
    const g = repairGstin(flat.slice(i, i + 15));
    if (!g) continue;
    const valid = gstinChecksum(g.slice(0, 14)) === g[14];
    // only keep a window that looks like a printed GSTIN: valid check digit, or labelled as one, or raw already in shape
    if (valid || /GST|GSTIN/.test(flat.slice(Math.max(0, i - 6), i)) || flat.slice(i, i + 15) === g) {
      found.push({ gstin: g, valid });
      i += 14;
    }
  }
  return found;
}

const BUYER = /\b(bill(ed)?\s*to|buyer|consignee|ship(ped)?\s*to|customer|party|m\/s\.?\s*:)/i;

function supplierGstin(rows: string[], own: string | null): string {
  const ownG = (own ?? "").toUpperCase();
  const seen: { gstin: string; valid: boolean; buyerRow: boolean; at: number }[] = [];
  let buyerZone = false;
  rows.forEach((row, at) => {
    if (BUYER.test(row)) buyerZone = true;
    for (const g of gstinsIn(row)) if (g.gstin !== ownG) seen.push({ ...g, buyerRow: buyerZone, at });
  });
  // the seller's GSTIN is printed in the header, above "Bill to"; a valid reading beats a broken one
  const pick = seen.find((g) => !g.buyerRow && g.valid) ?? seen.find((g) => !g.buyerRow) ?? seen.find((g) => g.valid) ?? seen[0];
  return pick?.gstin ?? "";
}

// ── header facts ───────────────────────────────────────────────────────────

const NOT_A_NAME =
  /(tax\s*invoice|invoice|gstin|gst\s*no|\bpan\b|phone|mob(ile)?|\bph\b|tel|email|e-mail|www\.|@|original|duplicate|triplicate|recipient|cash\s*memo|bill\s*of\s*supply|\bdate\b|\bstate\b|\bcode\b|\bpin\b|road|\bmarg\b|nagar|street|market|bazar|bazaar|gali|floor|plot|\bshop\s*no|near|opp\.?|estate|sector|district|bill\s*to|buyer|consignee|subject to|jurisdiction|\bno\b\.?\s*:)/i;
const BUSINESS =
  /\b(works|traders?|trading|enterprises?|industries|industry|agency|agencies|mills?|co\.?|company|corporation|pvt|private|ltd|limited|llp|stores?|sons|brothers|bros|textiles?|fabrics?|yarns?|emporium|mart|suppliers?|sales|impex|exports?|imports?|udyog|bhandar|kendra|creations)\b|&/i;

function supplierName(rows: string[]): string {
  const top = rows.slice(0, 10);
  let best: { name: string; score: number } | null = null;
  for (const [i, row] of top.entries()) {
    if (NOT_A_NAME.test(row)) continue;
    const cell = row.split("|").map((c) => c.trim()).find((c) => /[a-z]{3,}/i.test(c)) ?? "";
    const letters = (cell.match(/[a-z]/gi) ?? []).length;
    if (letters < 4 || letters < cell.replace(/\s/g, "").length * 0.6) continue;
    const score = (BUSINESS.test(cell) ? 4 : 0) + (cell === cell.toUpperCase() ? 1 : 0) + (10 - i) * 0.2;
    if (!best || score > best.score) best = { name: cell, score };
  }
  return (best?.name ?? "")
    .replace(/^m\/s\.?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b([A-Z])([A-Z]{3,})\b/g, (_, a: string, b: string) => a + b.toLowerCase()); // MAHALAXMI → Mahalaxmi, BCY stays
}

function billNo(rows: string[]): string {
  for (const row of rows) {
    const m =
      row.match(/\b(?:tax\s*)?(?:invoice|inv|bill|voucher|memo)\s*(?:no|number|num|#)\.?\s*[:.#|\-]*\s*([A-Z0-9][A-Z0-9/\-_.]*)/i) ??
      row.match(/(?:बिल|बीजक|रसीद)\s*(?:नं|नंबर|नम्बर|संख्या|क्रमांक)\.?\s*[:.#|\-]*\s*([A-Z0-9][A-Z0-9/\-_.]*)/i);
    if (m && /\d/.test(m[1]!)) return m[1]!.replace(/[.\-]$/, "");
  }
  return "";
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function datesIn(row: string): string[] {
  const out: string[] = [];
  const push = (d: number, m: number, y: number) => {
    const year = y < 100 ? 2000 + y : y;
    if (m < 1 || m > 12 || d < 1 || d > 31 || year < 2000 || year > 2100) return;
    out.push(`${year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
  };
  for (const m of row.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) push(+m[3]!, +m[2]!, +m[1]!);
  for (const m of row.matchAll(/\b(\d{1,2})\s*[/.\-]\s*(\d{1,2})\s*[/.\-]\s*(\d{2,4})\b/g)) push(+m[1]!, +m[2]!, +m[3]!); // Indian: day first
  for (const m of row.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?[\s\-.,]*([a-z]{3})[a-z]*[\s\-.,']*(\d{2,4})\b/gi)) {
    const mon = MONTHS.indexOf(m[2]!.toLowerCase());
    if (mon >= 0) push(+m[1]!, mon + 1, +m[3]!);
  }
  return out;
}

function billDate(rows: string[], today: string): string {
  const labelled = rows.filter((r) => /\b(date|dated|dt)\b|दिनांक|तारीख़|तारीख|तिथि/i.test(r)).flatMap(datesIn);
  const any = rows.flatMap(datesIn);
  // a bill cannot be from the future: a date after today is a misread
  return [...labelled, ...any].find((d) => d <= today) ?? today;
}

// ── amounts ────────────────────────────────────────────────────────────────

type Key = "taxable" | "cgst" | "sgst" | "igst" | "total" | "grand" | "skip";
const KEYS: [Key, RegExp][] = [
  ["skip", /\b(round(ed)?\s*off|discount|less|freight|balance|previous|paid|advance|received|total\s*(qty|quantity|pcs|items?)|hsn|e-?way)\b/i],
  ["taxable", /\b(taxable(\s*(value|amount|amt))?|sub\s*-?\s*total|assessable|amount\s*before\s*tax|total\s*before\s*tax)\b/i],
  ["igst", /\b(i\.?\s?gst|integrated\s*tax)\b/i],
  ["cgst", /\b(c\.?\s?gst|central\s*tax)\b/i],
  ["sgst", /\b(s\.?\s?gst|ut\.?\s?gst|state\s*tax)\b/i],
  ["grand", /\b(grand\s*total|net\s*(amount|amt|payable|total)|total\s*(amount|amt|invoice|value)|invoice\s*(total|value|amount)|amount\s*payable|bill\s*amount|payable)\b/i],
  // Hindi bills: "कुल योग" / "कुल रक़म" is the grand total; "कुल" or "योग" alone a total (no \b: it is ASCII-only)
  ["grand", /(कुल\s*(योग|रक़म|रकम|राशि)|टोटल)/],
  ["total", /\btotal\b/i],
  ["total", /(कुल|योग|जोड़)/],
];

/** Split a row at each money keyword; the amount for a keyword is the last figure before the next keyword. */
function keyed(row: string): { key: Key; value: number | null }[] {
  const hits: { key: Key; at: number; end: number }[] = [];
  for (const [key, re] of KEYS) {
    for (const m of row.matchAll(new RegExp(re.source, "gi"))) {
      if (!hits.some((h) => m.index! < h.end && m.index! + m[0].length > h.at)) hits.push({ key, at: m.index!, end: m.index! + m[0].length });
    }
  }
  hits.sort((a, b) => a.at - b.at);
  return hits.map((h, i) => {
    const seg = row.slice(h.end, hits[i + 1]?.at ?? row.length);
    const nums = money(tokens(seg));
    return { key: h.key, value: nums.length ? nums[nums.length - 1]! : null };
  });
}

// ── items ──────────────────────────────────────────────────────────────────

const UNITS: Record<string, string> = {
  kg: "kg", kgs: "kg", kilo: "kg", kilogram: "kg", g: "g", gm: "g", gms: "g", gram: "g", grams: "g",
  m: "m", mtr: "m", mtrs: "m", meter: "m", meters: "m", metre: "m", metres: "m",
  l: "l", ltr: "l", ltrs: "l", litre: "l", liter: "l", ml: "ml",
  pc: "pcs", pcs: "pcs", piece: "pcs", pieces: "pcs", nos: "pcs", unit: "pcs", units: "pcs",
  box: "box", boxes: "box", roll: "roll", rolls: "roll", bundle: "bundle", bundles: "bundle", cone: "cone", cones: "cone",
  dozen: "dozen", doz: "dozen", dz: "dozen", set: "set", sets: "set", pair: "pair", pairs: "pair", bag: "bag", bags: "bag",
  packet: "packet", pkt: "packet", pkts: "packet", ton: "ton", tonne: "ton", qtl: "quintal", quintal: "quintal", sqft: "sqft", ft: "ft",
  किलो: "kg", ग्राम: "g", मीटर: "m", लीटर: "l", पीस: "pcs", नग: "pcs", दर्जन: "dozen", बंडल: "bundle", बोरी: "bag", पैकेट: "packet", कोन: "cone",
};
const unitOf = (raw: string) => UNITS[raw.toLowerCase().replace(/\.$/, "")];

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.002);

type Item = Bill["items"][number];

function itemRow(row: string, carried: string): Omit<Item, "materialId"> | null {
  const ts = tokens(row);
  const serial = /^\d{1,3}\.?$/.test(ts[0]?.raw ?? "") && ts.length > 1 && ts[1]!.num === null;
  const at = ts.map((t, i) => ({ t, i })).filter(({ t, i }) => t.num !== null && !t.pct && t.num > 0 && !(serial && i === 0));
  // qty × rate = amount, the amount right of both. Take the right-most amount that works (the line value), and
  // of the pairs that give it, the one nearest to it: qty and rate sit just left of the amount column.
  let hit: { q: number; r: number } | null = null;
  for (let a = at.length - 1; a >= 2 && !hit; a--) {
    const amount = at[a]!.t.num!;
    if (amount < 1) continue;
    for (let x = 0; x < a; x++) {
      for (let y = x + 1; y < a; y++) {
        if (close(at[x]!.t.num! * at[y]!.t.num!, amount) && (!hit || x > hit.q)) hit = { q: x, r: y };
      }
    }
  }
  if (!hit) return null;
  const first = at[hit.q]!.i;
  // HSN: a 4–8 digit code without separators, before the figures
  const hsnTok = ts.slice(0, first).find((t) => /^\d{4}(\d{2})?(\d{2})?$/.test(t.raw));
  // the unit sits next to the qty ("4.000 kg") or in its own column after it, never inside the description
  const unitTok = ts.find((t, i) => i >= first - 1 && t.num === null && unitOf(t.raw));
  const words = ts
    .slice(0, first)
    .filter((t, i) => t !== hsnTok && t !== unitTok && !(serial && i === 0))
    .map((t) => t.raw)
    .join(" ")
    .trim();
  let description = WORDY.test(words) ? words : carried;
  description = description.replace(/^[\s|.\-]+|[\s|.\-]+$/g, "");
  if (!/[a-z]{2,}|[ऀ-ॿ]{2,}/i.test(description)) return null;
  // bills print Qty before Rate
  return { description, hsn: hsnTok?.raw ?? "", qty: at[hit.q]!.t.num!, unit: unitTok ? unitOf(unitTok.raw)! : "", rate: at[hit.r]!.t.num! };
}

// ── materials ──────────────────────────────────────────────────────────────

const STOP = new Set(["the", "and", "for", "with", "per", "pure", "best", "new", "quality", "grade", "type", "no"]);
/** Latin words of a name; Hindi is written in Latin letters first, so "ज़री धागा" meets "Zari". */
const words = (s: string) => (toLatin(s).toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !STOP.has(w));

function nameScore(desc: string[], name: string[]): number {
  if (!name.length) return 0;
  const shared = name.filter((w) => desc.some((d) => d === w || (w.length >= 4 && (d.startsWith(w) || w.startsWith(d)))));
  return shared.length ? shared.length / name.length + shared.length * 0.1 : 0;
}

/** The producer's material this bill line is, when the names share a real word ("Zari Thread (Gold)" ↔ "Zari", "ज़री" ↔ "ज़री"). */
export function matchMaterial(description: string, materials: MaterialHint[]): string {
  const desc = words(description);
  let best: { id: string; score: number } | null = null;
  for (const m of materials) {
    const score = Math.max(nameScore(desc, words(m.name)), m.nameHi ? nameScore(desc, words(m.nameHi)) : 0);
    if (score > 0 && (!best || score > best.score)) best = { id: m.id, score };
  }
  return best?.id ?? "";
}

// ── the whole bill ─────────────────────────────────────────────────────────

/** Read a bill from its text. Null when the text does not look like a bill at all. */
export function parseBillText(text: string, ctx: TextParseContext): Bill | null {
  const rows = text
    .split(/\r?\n/)
    .map((r) => asciiDigits(r).replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!rows.length) return null;

  const items: Item[] = [];
  const found: Partial<Record<Exclude<Key, "skip">, number[]>> = {};
  let carried = "";
  for (const row of rows) {
    const keys = keyed(row);
    if (keys.length) {
      for (const k of keys) if (k.key !== "skip" && k.value !== null) (found[k.key] ??= []).push(k.value);
      carried = "";
      continue;
    }
    const item = itemRow(row, carried);
    if (item) {
      items.push({ ...item, materialId: matchMaterial(item.description, ctx.materials) });
      carried = "";
    } else if (!money(tokens(row)).length && WORDY.test(row)) {
      carried = row.replace(/\|/g, " "); // a description wrapped onto its own line, figures on the next
    }
  }

  const itemsTotal = round2(items.reduce((a, i) => a + i.qty * i.rate, 0));
  const last = (k: Exclude<Key, "skip">) => found[k]?.[found[k]!.length - 1] ?? null;
  const grand = Math.max(...(found.grand ?? []), ...(found.total ?? []).filter((t) => t > itemsTotal + TOLERANCE), 0) || null;
  const plainTotal = last("total");

  let cgst = last("cgst");
  let sgst = last("sgst");
  let igst = last("igst");
  if (cgst !== null && sgst === null) sgst = cgst; // CGST and SGST are always equal halves
  if (sgst !== null && cgst === null) cgst = sgst;

  let taxable = last("taxable") ?? (itemsTotal > 0 ? itemsTotal : plainTotal !== null && plainTotal !== grand ? plainTotal : null);
  let total = grand ?? (plainTotal !== null && taxable !== null && plainTotal > taxable + TOLERANCE ? plainTotal : null);

  const gstin = supplierGstin(rows, ctx.ownGstin);
  const supplierState = validateGstin(gstin).state ?? stateForCode(gstin.slice(0, 2));
  const intra = !supplierState || supplierState === ctx.producerState;

  if (taxable === null && total !== null) {
    const tax = (cgst ?? 0) + (sgst ?? 0) + (igst ?? 0);
    taxable = tax > 0 ? round2(total - tax) : total;
  }
  if (taxable === null) taxable = 0;
  if (cgst === null && sgst === null && igst === null && total !== null && total > taxable + TOLERANCE) {
    // only the total is printed: the difference is the tax, split by where the supplier is
    const tax = round2(total - taxable);
    if (intra) cgst = sgst = round2(tax / 2);
    else igst = tax;
  }
  cgst ??= 0;
  sgst ??= 0;
  igst ??= 0;
  total ??= round2(taxable + cgst + sgst + igst);

  if (!items.length && !gstin && total === 0) return null;

  // a line without a printed unit takes its material's unit
  for (const it of items) if (!it.unit) it.unit = ctx.materials.find((m) => m.id === it.materialId)?.unit ?? "pcs";

  return {
    supplierName: supplierName(rows),
    supplierGstin: gstin,
    billNo: billNo(rows),
    billDate: billDate(rows, ctx.today),
    items,
    taxable: round2(taxable),
    cgst: round2(cgst),
    sgst: round2(sgst),
    igst: round2(igst),
    total: round2(total),
  };
}

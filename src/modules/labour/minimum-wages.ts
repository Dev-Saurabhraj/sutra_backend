// L4 · Minimum-wage check. Rates are data: state, trade, area, effective from, source.
//
// We compare against the UNSKILLED rate, the lowest floor for any worker in that state, trade and area. A rate
// below it is below the minimum whatever the worker's skill, so the warning is never a false alarm. A skilled weaver
// may be owed more; we do not guess skill levels from free text.
// The check never blocks and always says "check with your labour office". No table entry for the state → say nothing.
// Rates change every April and October (VDA). Add a new entry with the new effectiveFrom; old entries stay for history.

import { round2 } from "../../shared/money.js";
import { dayRate, type WageTypeKind } from "./wages.js";

export type Trade = "TEXTILE" | "GENERAL";

export type MinimumWageRule = {
  state: string;
  trade: Trade;
  /** Lower-case city/district names this rate is limited to; empty = rest of the state. */
  areas: string[];
  areaLabel: string;
  /** The same place in Hindi, for the Hindi warning (RULES B1). */
  areaLabelHi: string;
  /** Unskilled minimum per day (monthly ÷ 26, as the notifications compute it). */
  perDay: number;
  effectiveFrom: string; // YYYY-MM-DD
  sourceUrl: string;
  sourceNote: string;
};

// MP: Labour Commissioner's official document list (orders of 30.09.2026 are listed there; the portal has no direct file link).
const MP_OCT_2026 = "https://labour.mponline.gov.in/Portal/Services/Shram/DMS/Citizen/Display_Documents.aspx?Sid=8";
// UP: the October 2026 VDA order is not yet on uplabour.gov.in; amounts checked against this and two other compliance sites.
const UP_OCT_2026 = "https://teamleaseregtech.com/updates/article/60632/govt-of-uttar-pradesh-issued-a-notification-regarding-revision-of-vari";

/**
 * UP categories go by DISTRICT (order 374/36-2-2026-2041256 of 17.04.2026, uplabour.gov.in document-34.pdf):
 * I = Gautam Buddha Nagar and Ghaziabad districts; II = other districts with a Nagar Nigam; III = the rest.
 * The order does not name the category II districts: this list is UP's municipal corporations (re-check yearly).
 */
const UP_CAT1 = ["gautam buddh nagar", "noida", "greater noida", "ghaziabad"];
const UP_CAT2 = [
  "lucknow", "kanpur", "kanpur nagar", "agra", "varanasi", "prayagraj", "allahabad", "meerut", "bareilly", "aligarh", "moradabad",
  "saharanpur", "gorakhpur", "firozabad", "jhansi", "mathura", "vrindavan", "ayodhya", "shahjahanpur",
];

export const MINIMUM_WAGES: MinimumWageRule[] = [
  {
    state: "madhya pradesh", trade: "TEXTILE", areas: [], areaLabel: "Madhya Pradesh, textiles & made-ups", areaLabelHi: "मध्य प्रदेश (कपड़ा उद्योग)",
    perDay: 421, effectiveFrom: "2026-10-01", sourceUrl: MP_OCT_2026,
    sourceNote: "MP Labour Commissioner orders 22283/22284 of 30.09.2026, Khand-A (textile & made-ups, apparel, footwear): ₹6,500 + ₹4,450 VDA = ₹10,950/month",
  },
  {
    state: "madhya pradesh", trade: "GENERAL", areas: [], areaLabel: "Madhya Pradesh", areaLabelHi: "मध्य प्रदेश",
    perDay: 484, effectiveFrom: "2026-10-01", sourceUrl: MP_OCT_2026,
    sourceNote: "MP Labour Commissioner orders 22283/22284 of 30.09.2026, Khand-B (incl. handloom, powerloom): ₹9,575 + ₹3,000 VDA = ₹12,575/month",
  },
  {
    state: "uttar pradesh", trade: "GENERAL", areas: UP_CAT1, areaLabel: "Gautam Buddh Nagar / Ghaziabad", areaLabelHi: "गौतम बुद्ध नगर / ग़ाज़ियाबाद",
    perDay: 533.98, effectiveFrom: "2026-10-01", sourceUrl: UP_OCT_2026,
    sourceNote: "UP VDA notification of 21.10.2026 (from 01.10.2026), category I: ₹13,883.59/month",
  },
  {
    state: "uttar pradesh", trade: "GENERAL", areas: UP_CAT2, areaLabel: "UP municipal-corporation cities", areaLabelHi: "उत्तर प्रदेश के नगर निगम वाले शहरों",
    perDay: 507.3, effectiveFrom: "2026-10-01", sourceUrl: UP_OCT_2026,
    sourceNote: "UP VDA notification of 21.10.2026 (from 01.10.2026), category II: ₹13,189.68/month",
  },
  {
    state: "uttar pradesh", trade: "GENERAL", areas: [], areaLabel: "Uttar Pradesh, other districts", areaLabelHi: "उत्तर प्रदेश के बाकी ज़िलों",
    perDay: 481.93, effectiveFrom: "2026-10-01", sourceUrl: UP_OCT_2026,
    sourceNote: "UP VDA notification of 21.10.2026 (from 01.10.2026), category III: ₹12,530.25/month",
  },
];

// MP's lower textiles schedule (Khand-A) covers only textile & made-ups, apparel and footwear. Handloom and powerloom are
// general employments (Khand-B, Sl. 30 and 21) at the higher rate: putting them here would under-warn a weaver's employer.
const TEXTILE_INDUSTRIES = new Set(["textile", "textiles", "made-ups", "garment", "garments", "apparel", "tailoring", "footwear"]);

const STATE_ALIASES: Record<string, string> = { mp: "madhya pradesh", up: "uttar pradesh", "मध्य प्रदेश": "madhya pradesh", "उत्तर प्रदेश": "uttar pradesh" };

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

export type Place = { state: string; city: string; industryKey: string };

/** The unskilled minimum that applies on `on`, or null when we have no rate (then the app says nothing). */
export function minimumWageFor(place: Place, on: Date, table: MinimumWageRule[] = MINIMUM_WAGES): MinimumWageRule | null {
  const state = STATE_ALIASES[norm(place.state)] ?? norm(place.state);
  const city = norm(place.city);
  const day = on.toISOString().slice(0, 10);
  const inForce = table.filter((r) => r.state === state && r.effectiveFrom <= day);
  if (inForce.length === 0) return null;
  const textile = TEXTILE_INDUSTRIES.has(norm(place.industryKey));
  const fits = (r: MinimumWageRule) => r.areas.length === 0 || r.areas.includes(city);
  // A textile schedule if there is one, else the general one; a named area beats the rest of the state; latest wins.
  const pick = (trade: Trade) =>
    inForce
      .filter((r) => r.trade === trade && fits(r))
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.areas.length - a.areas.length)[0];
  return (textile ? pick("TEXTILE") : undefined) ?? pick("GENERAL") ?? null;
}

export type WageCheck = {
  minPerDay: number;
  workerPerDay: number;
  shortBy: number;
  areaLabel: string;
  effectiveFrom: string;
  sourceUrl: string;
  sourceNote: string;
  textHi: string;
  textEn: string;
};

/**
 * A gentle warning when a day or monthly rate is below the unskilled minimum; null otherwise.
 * Piece rates are not checked: the minimum depends on pieces a day, which the table does not hold.
 */
export function checkMinimumWage(worker: { wageType: WageTypeKind; rate: number }, rule: MinimumWageRule | null): WageCheck | null {
  if (!rule || worker.wageType === "PIECE") return null;
  const workerPerDay = dayRate(worker.wageType, worker.rate);
  if (workerPerDay >= rule.perDay) return null;
  const min = Math.ceil(rule.perDay);
  return {
    minPerDay: rule.perDay,
    workerPerDay,
    shortBy: round2(rule.perDay - workerPerDay),
    areaLabel: rule.areaLabel,
    effectiveFrom: rule.effectiveFrom,
    sourceUrl: rule.sourceUrl,
    sourceNote: rule.sourceNote,
    textHi: `यह रोज़ ₹${Math.round(workerPerDay)} बनता है। ${rule.areaLabelHi} में सबसे कम न्यूनतम मज़दूरी लगभग ₹${min} रोज़ है। अपने श्रम कार्यालय से पक्का कर लें।`,
    textEn: `This works out to ₹${Math.round(workerPerDay)} a day. The lowest minimum wage in ${rule.areaLabel} is about ₹${min} a day. Please check with your labour office.`,
  };
}

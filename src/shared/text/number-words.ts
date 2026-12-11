// Numbers the way people say them in a short Hindi / Hinglish note: "do hazaar paanch sau", "dedh sau",
// "saade teen", "2 hazaar", "२५००". Pure functions.
import { asciiDigits } from "./phrase.js";

/** Plain number words. Ambiguous ones are left out: "saath" (60 / "with"), "tera" (13 / "your"), "bara" (12 / "big"). */
const WORDS: Record<string, number> = {
  ek: 1, do: 2, teen: 3, tin: 3, char: 4, chaar: 4, paanch: 5, panch: 5, pach: 5, chhe: 6, chhah: 6, chah: 6, chhai: 6,
  saat: 7, aath: 8, nau: 9, das: 10, gyarah: 11, gyara: 11, barah: 12, terah: 13, chaudah: 14, chauda: 14,
  pandrah: 15, pandra: 15, solah: 16, sola: 16, satrah: 17, satra: 17, atharah: 18, athara: 18, unnis: 19, unees: 19,
  bees: 20, bis: 20, pachees: 25, pachis: 25, tees: 30, chalis: 40, chaalis: 40, pachas: 50, pachaas: 50,
  sattar: 70, assi: 80, nabbe: 90,
  एक: 1, दो: 2, तीन: 3, चार: 4, पांच: 5, पाँच: 5, छह: 6, छः: 6, छे: 6, सात: 7, आठ: 8, नौ: 9, दस: 10,
  ग्यारह: 11, बारह: 12, तेरह: 13, चौदह: 14, पंद्रह: 15, पन्द्रह: 15, सोलह: 16, सत्रह: 17, अठारह: 18, उन्नीस: 19,
  बीस: 20, पच्चीस: 25, तीस: 30, चालीस: 40, पचास: 50, साठ: 60, सत्तर: 70, अस्सी: 80, नब्बे: 90,
  // fractions that stand alone and can be multiplied: "dedh sau" = 150, "dhai hazaar" = 2500
  dedh: 1.5, derh: 1.5, dhai: 2.5, dhaai: 2.5, ढाई: 2.5, डेढ़: 1.5, डेढ: 1.5,
};
const MULTIPLIERS: Record<string, number> = {
  sau: 100, सौ: 100, hazaar: 1000, hazar: 1000, hajar: 1000, hajaar: 1000, हज़ार: 1000, हजार: 1000, lakh: 100_000, lac: 100_000, लाख: 100_000,
};
/** "sava", "saade", "paune" shift the number that follows: "saade teen" = 3.5, "paune do sau" = 175. */
const SHIFTS: Record<string, number> = { sava: 0.25, sawa: 0.25, सवा: 0.25, saade: 0.5, sade: 0.5, saadhe: 0.5, sadhe: 0.5, साढ़े: 0.5, साढे: 0.5, paune: -0.25, pone: -0.25, पौने: -0.25 };

const has = (o: Record<string, number>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Every word that is part of saying a number (so it is not mistaken for an item's name). */
export function isNumberWord(word: string): boolean {
  const w = word.toLowerCase();
  return /^\d+(?:[.,]\d+)*$/.test(asciiDigits(w)) || has(WORDS, w) || has(MULTIPLIERS, w) || has(SHIFTS, w);
}

const digitValue = (w: string): number | null => {
  const t = asciiDigits(w).replace(/,/g, "");
  return /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : null;
};

/** Read one spoken number starting at tokens[start]. Null if no number starts there. */
function readAt(tokens: string[], start: number): { value: number; end: number } | null {
  let total = 0;
  let current: number | null = null;
  let shift = 0;
  let used = false;
  let i = start;
  for (; i < tokens.length; i++) {
    const t = tokens[i]!;
    const digits = digitValue(t);
    if (has(SHIFTS, t) && current === null && !shift) {
      const next = tokens[i + 1];
      if (next === undefined || !(digitValue(next) !== null || has(WORDS, next) || has(MULTIPLIERS, next))) break;
      shift = SHIFTS[t]!;
      continue;
    }
    if (digits !== null || has(WORDS, t)) {
      if (current !== null) break; // "6 4": two numbers, not one
      current = (digits ?? WORDS[t]!) + shift;
      shift = 0;
      used = true;
      continue;
    }
    if (has(MULTIPLIERS, t)) {
      // "sau rupaye" = 100; "sava sau" = 125
      total += ((current ?? 1) + (current === null ? shift : 0)) * MULTIPLIERS[t]!;
      current = null;
      shift = 0;
      used = true;
      continue;
    }
    break;
  }
  if (!used) return null;
  return { value: Math.round((total + (current ?? 0)) * 1000) / 1000, end: i };
}

/** The first number said in a short phrase; 0 if there is none. */
export function firstNumber(text: string): number {
  const tokens = asciiDigits(text)
    .toLowerCase()
    .split(/\s+/)
    // trim punctuation, keeping Devanagari vowel signs (marks) and decimal points inside numbers
    .map((t) => t.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, ""))
    .filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const r = readAt(tokens, i);
    if (r) return r.value;
  }
  return 0;
}

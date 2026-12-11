// Matching what people say or write to the names in their own books, across scripts and spellings:
// "सलीम" and "Salim", "saree" and "साड़ी", "dupatte" and "Dupatta". Pure functions.

const VOWELS: Record<string, string> = {
  अ: "a", आ: "aa", इ: "i", ई: "ii", उ: "u", ऊ: "uu", ऋ: "ri", ए: "e", ऐ: "ai", ओ: "o", औ: "au", ऑ: "o", ऍ: "e",
};
const MATRAS: Record<string, string> = {
  "ा": "aa", "ि": "i", "ी": "ii", "ु": "u", "ू": "uu", "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॅ": "e", "ॉ": "o",
};
const CONSONANTS: Record<string, string> = {
  क: "k", ख: "kh", ग: "g", घ: "gh", ङ: "n", च: "ch", छ: "chh", ज: "j", झ: "jh", ञ: "n",
  ट: "t", ठ: "th", ड: "d", ढ: "dh", ण: "n", त: "t", थ: "th", द: "d", ध: "dh", न: "n",
  प: "p", फ: "ph", ब: "b", भ: "bh", म: "m", य: "y", र: "r", ल: "l", व: "v",
  श: "sh", ष: "sh", स: "s", ह: "h",
};
/** Consonant + nukta: the sounds Hindi borrowed (ज़ = z, फ़ = f) and the flapped ड़ / ढ़. */
const NUKTA_FORMS: Record<string, string> = { क: "q", ख: "kh", ग: "g", ज: "z", ड: "r", ढ: "rh", फ: "f", य: "y" };
/** Precomposed nukta letters (U+0958–U+095F), in case the text was not decomposed. */
const PRECOMPOSED: Record<string, string> = { "क़": "q", "ख़": "kh", "ग़": "g", "ज़": "z", "ड़": "r", "ढ़": "rh", "फ़": "f", "य़": "y" };
const NUKTA = "़";
const VIRAMA = "्";
const DEVANAGARI_DIGITS = "०१२३४५६७८९";

/** "२५००" → "2500". */
export function asciiDigits(text: string): string {
  return text.replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)));
}

/**
 * Devanagari → plain Latin letters, the way people type Hindi on a phone ("सलीम" → "salim").
 * A matching aid, not a scholarly transliteration: the inherent "a" is dropped at the end of a word.
 * Latin text passes through unchanged.
 */
export function toLatin(text: string): string {
  const chars = [...asciiDigits(text)];
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    let cons = PRECOMPOSED[c] ?? CONSONANTS[c];
    if (cons !== undefined) {
      if (chars[i + 1] === NUKTA) {
        cons = NUKTA_FORMS[c] ?? cons;
        i++;
      }
      out += cons;
      const next = chars[i + 1];
      if (next !== undefined && MATRAS[next] !== undefined) {
        out += MATRAS[next];
        i++;
      } else if (next === VIRAMA) {
        i++;
      } else if (next !== undefined && (isConsonant(next) || next === "ं" || next === "ँ" || next === "ः")) {
        out += "a"; // inherent vowel inside a word; dropped at the end
      }
      continue;
    }
    if (VOWELS[c] !== undefined) out += VOWELS[c];
    else if (c === "ं" || c === "ँ") out += "n";
    else if (c === "ः") out += "h";
    else if (c === NUKTA || c === VIRAMA) continue;
    else if (c === "।" || c === "॥") out += ".";
    else out += c;
  }
  return out;
}

const isConsonant = (c: string) => CONSONANTS[c] !== undefined || PRECOMPOSED[c] !== undefined;

/**
 * A sound-alike key for one word, so spellings of the same name meet: "saree" / "saari" / "साड़ी" → "sri",
 * "Salim" / "सलीम" → "slim". Aspiration and long vowels are dropped, doubled letters collapsed, and every "a"
 * after the first letter removed (Hindi spellings disagree most on it). Digits are kept as they are.
 */
export function soundKey(word: string): string {
  let w = toLatin(word).toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!w || /^\d+$/.test(w)) return w;
  w = w
    .replace(/ph/g, "f")
    .replace(/([kgcjtdbsr])h/g, "$1")
    .replace(/([kgcjtdbsr])h/g, "$1") // twice, so "chh" and "ch" meet
    .replace(/w/g, "v")
    .replace(/z/g, "j")
    .replace(/q/g, "k")
    .replace(/x/g, "ks")
    .replace(/y$/, "i")
    .replace(/ee|ea/g, "i")
    .replace(/oo/g, "u")
    .replace(/ai/g, "e")
    .replace(/au/g, "o")
    .replace(/(.)\1+/g, "$1");
  return w[0] + w.slice(1).replace(/a/g, "");
}

/** The words of a phrase, Latin or Devanagari (digits kept), lower-cased. */
export function wordsOf(text: string): string[] {
  return asciiDigits(text).toLowerCase().match(/[a-z0-9ऀ-ॣ०-ॿ]+/g) ?? [];
}

/** One key for a whole phrase ("Lal wali" → "ll vli"): what learned names are stored under. */
export function phraseKey(text: string): string {
  return wordsOf(text).map(soundKey).filter(Boolean).join(" ");
}

/** Edit distance between two short strings. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** Do two sound keys name the same thing? Exact for short keys; one slip allowed from 4 letters, two from 7. */
export function soundsAlike(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (/\d/.test(a) || /\d/.test(b)) return false; // "40s" and "60s" are different yarns
  const shorter = Math.min(a.length, b.length);
  const allowed = shorter >= 7 ? 2 : shorter >= 4 ? 1 : 0;
  return allowed > 0 && editDistance(a, b) <= allowed;
}

/** Does `phrase` (a phraseKey) appear as whole words inside `inKey` (another phraseKey)? */
export function containsPhrase(inKey: string, phrase: string): boolean {
  return !!phrase && ` ${inKey} `.includes(` ${phrase} `);
}

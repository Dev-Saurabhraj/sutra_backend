// AL1: learning from the owner's corrections. Pure functions, so the rules are tested and easy to explain.
import { pickItem } from "../../ai/rule-voice-parser.js";
import { ITEM_FIELD, type LearnedName, type VoiceAction } from "../../ai/voice-parser.js";
import { containsPhrase, phraseKey } from "../../shared/text/phrase.js";
import type { AliasRow } from "./alias.repository.js";

type Item = { id: string; name: string; nameHi: string };
export type Catalog = { products: Item[]; materials: Item[] };

const itemsFor = (a: VoiceAction, c: Catalog) => (ITEM_FIELD[a.kind] === "materialId" ? c.materials : c.products);

/** Names learned from voice notes (bill-line names are per supplier and used on bills only). */
export function voiceNames(rows: AliasRow[]): LearnedName[] {
  return rows.filter((r) => r.scope === "").map((r) => ({ kind: r.kind, phrase: r.phrase, heard: r.heard, targetId: r.targetId }));
}

/**
 * After any parser: a learned name decides the item (the owner's word beats the AI's guess), and a guess is no
 * guess when the business has only one item of that kind.
 */
export function settleItems(actions: VoiceAction[], learned: LearnedName[], catalog: Catalog): VoiceAction[] {
  return actions.map((a) => {
    const field = ITEM_FIELD[a.kind];
    if (!field) return { ...a, guessed: false };
    const items = itemsFor(a, catalog);
    const kind = field === "productId" ? "PRODUCT" : "MATERIAL";
    const key = phraseKey(a.itemWords);
    const taught = key
      ? learned.filter((l) => l.kind === kind && items.some((i) => i.id === l.targetId) && containsPhrase(key, l.phrase)).sort((x, y) => y.phrase.length - x.phrase.length)[0]
      : undefined;
    if (taught) return { ...a, [field]: taught.targetId, guessed: false };
    if (items.length === 1) return { ...a, [field]: items[0]!.id, guessed: false };
    return a;
  });
}

/**
 * What to remember when the owner picks the item for an action, or null when nothing should be learned: no words
 * were said for it, or the words clearly name a different item (a mishearing, not a nickname).
 */
export function nameToLearn(a: VoiceAction, chosenId: string, catalog: Catalog): AliasRow | null {
  const field = ITEM_FIELD[a.kind];
  const heard = a.itemWords.trim();
  const phrase = phraseKey(heard);
  if (!field || !phrase) return null;
  const items = itemsFor(a, catalog);
  const own = pickItem(heard, heard, items, field === "productId" ? "PRODUCT" : "MATERIAL");
  if (own && !own.guessed && own.id !== chosenId) return null;
  return { kind: field === "productId" ? "PRODUCT" : "MATERIAL", scope: "", phrase, heard, targetId: chosenId };
}

/**
 * Bill lines this supplier has printed before take the material the owner chose then. Only the same supplier's
 * names count: a generic line ("Item 1") on one supplier's bill says nothing about another's. Returns which lines
 * were filled from memory.
 */
export function applyBillNames<L extends { description: string; materialId: string }>(
  lines: L[], rows: AliasRow[], supplierId: string | null, owned: Set<string>,
): { lines: L[]; learned: boolean[] } {
  const known = supplierId ? rows.filter((r) => r.kind === "MATERIAL" && r.scope === supplierId && owned.has(r.targetId)) : [];
  const learned: boolean[] = [];
  const out = lines.map((l) => {
    const key = phraseKey(l.description);
    const hit = key ? known.find((r) => r.phrase === key) : undefined;
    learned.push(!!hit);
    return hit ? { ...l, materialId: hit.targetId } : l;
  });
  return { lines: out, learned };
}

/** What a saved bill teaches: each kept line's printed name → the material the owner chose, for this supplier. */
export function billNamesToLearn(lines: { description: string; materialId: string }[], supplierId: string): AliasRow[] {
  return lines.flatMap((l) => {
    const phrase = phraseKey(l.description);
    return phrase && l.materialId ? [{ kind: "MATERIAL" as const, scope: supplierId, phrase, heard: l.description.slice(0, 120), targetId: l.materialId }] : [];
  });
}

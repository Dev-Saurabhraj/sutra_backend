import { describe, expect, it } from "vitest";
import type { VoiceAction } from "../../ai/voice-parser.js";
import { phraseKey } from "../../shared/text/phrase.js";
import type { AliasRow } from "./alias.repository.js";
import { applyBillNames, billNamesToLearn, nameToLearn, settleItems, voiceNames } from "./learning.js";

const catalog = {
  products: [
    { id: "saree", name: "Chanderi Saree", nameHi: "चंदेरी साड़ी" },
    { id: "dupatta", name: "Chanderi Dupatta", nameHi: "चंदेरी दुपट्टा" },
  ],
  materials: [{ id: "zari", name: "Zari", nameHi: "ज़री" }],
};
const act = (over: Partial<VoiceAction>): VoiceAction => ({
  kind: "PRODUCE", productId: "saree", materialId: "", qty: 4, amount: 0, party: "", guessed: true, itemWords: "", ...over,
});

describe("voice: learning from corrections (AL1)", () => {
  it("learns the words the owner used when they pick the item", () => {
    expect(nameToLearn(act({ itemWords: "lal wali" }), "dupatta", catalog)).toEqual({
      kind: "PRODUCT", scope: "", phrase: phraseKey("lal wali"), heard: "lal wali", targetId: "dupatta",
    });
  });

  it("does not learn a mishearing: the words clearly name another item", () => {
    expect(nameToLearn(act({ itemWords: "saree" }), "dupatta", catalog)).toBeNull();
  });

  it("learns nothing when no words were said for the item, or for money", () => {
    expect(nameToLearn(act({ itemWords: "" }), "dupatta", catalog)).toBeNull();
    expect(nameToLearn(act({ kind: "PAYMENT_RECEIVED", itemWords: "lal" }), "dupatta", catalog)).toBeNull();
  });

  it("a learned name beats the AI's guess; a single item is never a guess", () => {
    const learned = voiceNames([{ kind: "PRODUCT", scope: "", phrase: phraseKey("lal wali"), heard: "lal wali", targetId: "dupatta" }]);
    const [taught] = settleItems([act({ itemWords: "lal wali", productId: "saree" })], learned, catalog);
    expect(taught).toMatchObject({ productId: "dupatta", guessed: false });
    const [only] = settleItems([act({ kind: "PURCHASE", productId: "", materialId: "", itemWords: "maal" })], [], catalog);
    expect(only).toMatchObject({ materialId: "zari", guessed: false });
    const [still] = settleItems([act({ itemWords: "" })], [], catalog);
    expect(still?.guessed).toBe(true);
  });

  it("voice names leave bill-line names out", () => {
    const rows: AliasRow[] = [
      { kind: "MATERIAL", scope: "", phrase: "x", heard: "x", targetId: "zari" },
      { kind: "MATERIAL", scope: "sup-1", phrase: "y", heard: "y", targetId: "zari" },
    ];
    expect(voiceNames(rows).map((r) => r.phrase)).toEqual(["x"]);
  });
});

describe("bills: each supplier's item names (AL1)", () => {
  const rows: AliasRow[] = billNamesToLearn([{ description: "Zari 2ply golden", materialId: "zari" }], "mahalaxmi");

  it("remembers a kept line under its supplier", () => {
    expect(rows).toEqual([{ kind: "MATERIAL", scope: "mahalaxmi", phrase: phraseKey("Zari 2ply golden"), heard: "Zari 2ply golden", targetId: "zari" }]);
    expect(billNamesToLearn([{ description: "Packing", materialId: "" }], "mahalaxmi")).toEqual([]);
  });

  it("fills the same line on that supplier's next bill, and says so", () => {
    const r = applyBillNames([{ description: "ZARI 2PLY GOLDEN", materialId: "" }, { description: "Freight", materialId: "" }], rows, "mahalaxmi", new Set(["zari"]));
    expect(r.lines.map((l) => l.materialId)).toEqual(["zari", ""]);
    expect(r.learned).toEqual([true, false]);
  });

  it("does not carry one supplier's names to another, or to a material that is gone", () => {
    expect(applyBillNames([{ description: "Zari 2ply golden", materialId: "" }], rows, "other", new Set(["zari"])).learned).toEqual([false]);
    expect(applyBillNames([{ description: "Zari 2ply golden", materialId: "" }], rows, "mahalaxmi", new Set()).learned).toEqual([false]);
  });
});

import { describe, expect, it } from "vitest";
import { phraseKey } from "../shared/text/phrase.js";
import { RuleVoiceParser } from "./rule-voice-parser.js";
import type { VoiceContext } from "./voice-parser.js";

const ctx: VoiceContext = {
  products: [
    { id: "saree", name: "Chanderi Silk-Cotton Saree: Asharfi Buti", nameHi: "चंदेरी सिल्क-कॉटन साड़ी" },
    { id: "dupatta", name: "Chanderi Dupatta", nameHi: "चंदेरी दुपट्टा" },
  ],
  materials: [
    { id: "resham", name: "Silk yarn", nameHi: "रेशम धागा", unit: "kg" },
    { id: "zari", name: "Zari", nameHi: "ज़री", unit: "kg" },
  ],
  workers: [
    { id: "w1", name: "Salim Ansari" },
    { id: "w2", name: "Mohd. Irfan" },
  ],
};
const parser = new RuleVoiceParser();

describe("RuleVoiceParser", () => {
  it("parses the demo sentence; the second part keeps the saree named in the first", async () => {
    const r = await parser.parse("aaj 6 saree bani, 4 Jaipur bheji", ctx);
    expect(r?.parser).toBe("rules");
    expect(r?.actions).toEqual([
      { kind: "PRODUCE", productId: "saree", materialId: "", qty: 6, amount: 0, party: "", guessed: false, itemWords: "saree" },
      { kind: "SALE", productId: "saree", materialId: "", qty: 4, amount: 0, party: "Jaipur", guessed: false, itemWords: "" },
    ]);
    expect(r?.replyHi).toContain("Jaipur");
  });

  it("understands Devanagari and picks the named product", async () => {
    const r = await parser.parse("आज 10 दुपट्टे बने", ctx);
    expect(r?.actions[0]).toMatchObject({ kind: "PRODUCE", productId: "dupatta", qty: 10, guessed: false });
  });

  it("understands Hindi number words and Hindi cities", async () => {
    const r = await parser.parse("teen saree बनी और do भोपाल भेजी", ctx);
    expect(r?.actions.map((a) => [a.kind, a.qty, a.party])).toEqual([
      ["PRODUCE", 3, ""],
      ["SALE", 2, "Bhopal"],
    ]);
  });

  it("records payments, with amounts said in words", async () => {
    expect((await parser.parse("Jaipur se 5000 rupaye mile", ctx))?.actions[0]).toMatchObject({ kind: "PAYMENT_RECEIVED", amount: 5000, party: "Jaipur" });
    expect((await parser.parse("Jaipur se do hazaar paanch sau rupaye mile", ctx))?.actions[0]).toMatchObject({ amount: 2500 });
  });

  it("asks instead of guessing when the item is not named", async () => {
    const r = await parser.parse("aaj 4 bani", ctx);
    expect(r?.actions[0]).toMatchObject({ kind: "PRODUCE", qty: 4, guessed: true });
  });

  it("treats a word shared by two products as a guess", async () => {
    const r = await parser.parse("4 chanderi bani", ctx);
    expect(r?.actions[0]).toMatchObject({ guessed: true, itemWords: "chanderi" });
  });

  it("uses a name the owner taught, in either script", async () => {
    const learned = [{ kind: "PRODUCT" as const, phrase: phraseKey("lal wali"), heard: "lal wali", targetId: "dupatta" }];
    const r = await parser.parse("aaj 4 lal wali bani", { ...ctx, learned });
    expect(r?.actions[0]).toMatchObject({ productId: "dupatta", guessed: false, itemWords: "lal wali" });
    const hi = await parser.parse("आज 4 लाल वाली बनी", { ...ctx, learned });
    expect(hi?.actions[0]).toMatchObject({ productId: "dupatta", guessed: false });
  });

  it("pays a karigar named in Hindi script or slightly misheard, with the amount in words", async () => {
    expect((await parser.parse("सलीम को दो हज़ार दिए", ctx))?.actions[0]).toMatchObject({ kind: "WAGE_PAID", amount: 2000, party: "Salim Ansari" });
    expect((await parser.parse("salem ko 1500 diye", ctx))?.actions[0]).toMatchObject({ kind: "WAGE_PAID", party: "Salim Ansari" });
    expect((await parser.parse("irfan ko dedh hazaar diye", ctx))?.actions[0]).toMatchObject({ kind: "WAGE_PAID", amount: 1500, party: "Mohd. Irfan" });
  });

  it("records a material that came in", async () => {
    const r = await parser.parse("saade teen kilo resham aaya", ctx);
    expect(r?.actions[0]).toMatchObject({ kind: "PURCHASE", materialId: "resham", qty: 3.5, guessed: false });
    expect(r?.replyHi).toContain("रेशम");
    expect((await parser.parse("5 kilo ज़री आई", ctx))?.actions[0]).toMatchObject({ materialId: "zari" });
  });

  it("does not read 'rupaye' as a material arriving", async () => {
    const r = await parser.parse("bijli ka 1200 rupaye diya", ctx);
    expect(r?.actions).toEqual([expect.objectContaining({ kind: "EXPENSE", amount: 1200, party: "ELECTRICITY" })]);
  });

  it("returns null when nothing is understood", async () => {
    expect(await parser.parse("namaste kaise ho", ctx)).toBeNull();
  });
});

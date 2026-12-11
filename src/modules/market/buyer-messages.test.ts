import { describe, expect, it } from "vitest";
import { buyerMessages, buyerText, type ChatRow } from "./buyer-messages.js";

const at = new Date("2026-12-12T10:00:00Z");
const row = (over: Partial<ChatRow>): ChatRow => ({ id: "m", sender: "SUTRA", text: "", textHi: null, textEn: null, internal: false, createdAt: at, ...over });

// what the agents write: the owner's plan (internal) and a deal line whose Hindi side carries the margin
const plan = row({ id: "plan", internal: true, text: "🤖 Sutra ने तैयार किया … मार्जिन 10.1%", textHi: "🤖 Sutra ने तैयार किया … मार्जिन 10.1%", textEn: "Sutra prepared: … floor ₹3330 … margin 10.1%" });
const deal = row({ id: "deal", text: "🤖 सौदा पक्का ✅ … मार्जिन 10.6%", textHi: "🤖 सौदा पक्का ✅ … मार्जिन 10.6%", textEn: "Deal ✅ 400 × Chanderi Saree at ₹3,350/pc" });
const asked = row({ id: "ask", sender: "BUYER", text: "3350 for option 1, last price", textEn: "3350 for option 1, last price" });
const maker = row({ id: "mk", sender: "PRODUCER", text: "कल भेज देंगे", textHi: "कल भेज देंगे", textEn: "Will send tomorrow" });
const untranslated = row({ id: "mk2", sender: "PRODUCER", text: "कल भेज देंगे", textHi: "कल भेज देंगे", textEn: null });

describe("buyer's view of an order chat", () => {
  it("drops owner-only notes", () => {
    expect(buyerText(plan)).toBeNull();
    expect(buyerMessages([plan, deal]).map((m) => m.id)).toEqual(["deal"]);
  });

  it("shows Sutra's English line only, never the owner's Hindi (no floor, no margin anywhere)", () => {
    const view = buyerMessages([asked, plan, deal]);
    const all = JSON.stringify(view);
    expect(all).not.toMatch(/floor|margin|मार्जिन/i);
    expect(view.find((m) => m.id === "deal")).toMatchObject({ text: "Deal ✅ 400 × Chanderi Saree at ₹3,350/pc", original: "Deal ✅ 400 × Chanderi Saree at ₹3,350/pc", translated: false, mine: false });
  });

  it("skips a Sutra row with no English rather than show its Hindi", () => {
    expect(buyerText(row({ text: "सिर्फ़ हिंदी", textHi: "सिर्फ़ हिंदी", textEn: null }))).toBeNull();
    expect(buyerText(row({ text: "सिर्फ़ हिंदी", textEn: "  " }))).toBeNull();
  });

  it("keeps the buyer's own words and the maker's translated note with its original", () => {
    const [mine, theirs, raw] = buyerMessages([asked, maker, untranslated]);
    expect(mine).toMatchObject({ mine: true, text: "3350 for option 1, last price" });
    expect(theirs).toMatchObject({ mine: false, text: "Will send tomorrow", original: "कल भेज देंगे", translated: true });
    expect(raw).toMatchObject({ text: "कल भेज देंगे", translated: false });
  });

  it("an internal note from anyone stays hidden", () => {
    expect(buyerText(row({ sender: "PRODUCER", text: "cost note", textEn: "cost note", internal: true }))).toBeNull();
  });
});

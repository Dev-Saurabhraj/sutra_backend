import { describe, expect, it } from "vitest";
import type { CatalogItem } from "./agent.repository.js";
import {
  askedQty,
  askedRate,
  DEFAULT_LEAD_DAYS,
  looksLikeOrder,
  matchProduct,
  mentionsNumber,
  mergeAsk,
  OrderAskSchema,
  orderAskTask,
  productCandidates,
  readOrderRules,
  utrIn,
  wantedDate,
} from "./buyer-intake.js";

const NOW = new Date("2026-12-12T06:00:00Z");
const ymd = (d: Date) => d.toISOString().slice(0, 10);

const item = (id: string, name: string, nameHi: string, category: string, price: number): CatalogItem => ({ id, name, nameHi, category, price, stock: 0 });
const CATALOG: CatalogItem[] = [
  item("sc", "Chanderi Silk-Cotton Saree", "चंदेरी सिल्क-कॉटन साड़ी", "Silk-Cotton Saree", 3200),
  item("silk", "Pure Silk Chanderi Saree, Zari Border", "शुद्ध रेशम चंदेरी साड़ी, ज़री बॉर्डर", "Pure Silk Saree", 9500),
  item("dup", "Chanderi Dupatta", "चंदेरी दुपट्टा", "Dupatta", 850),
  item("suit", "Chanderi Suit Fabric Set (3 pc)", "चंदेरी सूट सेट (3 पीस)", "Suit Set", 1600),
];

describe("utrIn / looksLikeOrder", () => {
  it("finds a 12-digit UTR and nothing else", () => {
    expect(utrIn("paid, UTR 412345678901")).toBe("412345678901");
    expect(utrIn("call me on 9876543210")).toBeNull();
  });

  it("an ask with a number is an order; a payment note is not", () => {
    expect(looksLikeOrder("Need 500 cotton sarees by 30 Dec")).toBe(true);
    expect(looksLikeOrder("200 dupatte chahiye")).toBe(true);
    expect(looksLikeOrder("do sau saree bhejo")).toBe(true);
    expect(looksLikeOrder("paid, UTR 412345678901, please send")).toBe(false);
    expect(looksLikeOrder("need sarees")).toBe(false);
    expect(looksLikeOrder("what is the status?")).toBe(false);
  });
});

describe("wantedDate", () => {
  it("reads day-month, month-day and slash dates", () => {
    expect(ymd(wantedDate("by 30 Dec", NOW))).toBe("2026-12-30");
    expect(ymd(wantedDate("by 30th December", NOW))).toBe("2026-12-30");
    expect(ymd(wantedDate("before Jan 5", NOW))).toBe("2027-01-05");
    expect(ymd(wantedDate("by 28/12", NOW))).toBe("2026-12-28");
  });

  it("a date already past means next year", () => {
    expect(ymd(wantedDate("by 2 Dec", NOW))).toBe("2027-12-02");
  });

  it("reads days and weeks, Hindi too", () => {
    expect(ymd(wantedDate("in 10 days", NOW))).toBe("2026-12-22");
    expect(ymd(wantedDate("15 din mein", NOW))).toBe("2026-12-27");
    expect(ymd(wantedDate("2 hafte mein", NOW))).toBe("2026-12-26");
  });

  it("no date → the default lead time", () => {
    const days = (wantedDate("need 100 dupattas", NOW).getTime() - NOW.getTime()) / 86_400_000;
    expect(days).toBe(DEFAULT_LEAD_DAYS);
  });
});

describe("askedQty", () => {
  it("takes the quantity, not the date, phone or price", () => {
    expect(askedQty("Need 500 cotton sarees by 30 Dec")).toBe(500);
    expect(askedQty("by 28/12 send 120 dupattas")).toBe(120);
    expect(askedQty("9876543210 - 50 suits @ ₹1500")).toBe(50);
    expect(askedQty("1,200 sarees in 20 days")).toBe(1200);
  });

  it("reads number words", () => {
    expect(askedQty("do sau saree chahiye")).toBe(200);
    expect(askedQty("dedh sau dupatte")).toBe(150);
  });

  it("no number → 0", () => {
    expect(askedQty("need some sarees")).toBe(0);
  });
});

describe("matchProduct / productCandidates", () => {
  it("the demo message names the silk-cotton saree", () => {
    expect(matchProduct("Need 500 cotton sarees by 30 Dec", CATALOG)?.id).toBe("sc");
  });

  it("matches by sound across spellings and scripts", () => {
    expect(matchProduct("200 dupatte chahiye", CATALOG)?.id).toBe("dup");
    expect(matchProduct("100 दुपट्टा भेजो", CATALOG)?.id).toBe("dup");
    expect(matchProduct("50 suit set", CATALOG)?.id).toBe("suit");
    expect(matchProduct("30 zari border saris", CATALOG)?.id).toBe("silk");
  });

  it("'pieces' does not point at the suit set", () => {
    expect(matchProduct("500 pieces of dupatta", CATALOG)?.id).toBe("dup");
  });

  it("a tie is not a guess: no match, and the tied items are offered", () => {
    expect(matchProduct("100 chanderi sarees", CATALOG)).toBeNull();
    expect(productCandidates("100 chanderi sarees", CATALOG).map((c) => c.id).sort()).toEqual(["sc", "silk"]);
  });

  it("nothing named → nothing", () => {
    expect(matchProduct("need 100 by Friday", CATALOG)).toBeNull();
    expect(productCandidates("need 100 by Friday", CATALOG)).toEqual([]);
  });

  it("a one-item catalog needs no name", () => {
    expect(matchProduct("100 please", [CATALOG[2]!])?.id).toBe("dup");
  });
});

describe("readOrderRules / mergeAsk", () => {
  it("rules alone read the demo message", () => {
    expect(readOrderRules("Need 500 cotton sarees by 30 Dec", CATALOG, NOW)).toEqual({ productId: "sc", qty: 500, wantedBy: "2026-12-30", targetRate: null });
  });

  it("no model answer → the rules", () => {
    expect(mergeAsk(null, "200 dupatte chahiye 2 hafte mein", CATALOG, NOW)).toEqual({ productId: "dup", qty: 200, wantedBy: "2026-12-26", targetRate: null });
  });

  it("trusts the model where it agrees with the catalog", () => {
    const ai = { isOrder: true, productId: "silk", qty: 40, wantedBy: "2027-01-10", targetRate: null };
    expect(mergeAsk(ai, "40 of the zari ones by 10 jan", CATALOG, NOW)).toEqual({ productId: "silk", qty: 40, wantedBy: "2027-01-10", targetRate: null });
  });

  it("an invented product id, a missing qty or a past date fall back to the rules", () => {
    const ai = { isOrder: true, productId: "made-up", qty: null, wantedBy: "2020-01-01", targetRate: null };
    expect(mergeAsk(ai, "Need 500 cotton sarees by 30 Dec", CATALOG, NOW)).toEqual({ productId: "sc", qty: 500, wantedBy: "2026-12-30", targetRate: null });
  });

  it("the model can settle a tie the rules could not", () => {
    const ai = { isOrder: true, productId: "silk", qty: 100, wantedBy: null, targetRate: null };
    expect(mergeAsk(ai, "100 chanderi sarees", CATALOG, NOW)?.productId).toBe("silk");
    expect(mergeAsk(null, "100 chanderi sarees", CATALOG, NOW)).toBeNull();
  });

  it("no product and no quantity → null", () => {
    expect(mergeAsk(null, "hello, are you open?", CATALOG, NOW)).toBeNull();
  });
});

describe("askedRate", () => {
  it("reads the price per piece in its usual forms", () => {
    expect(askedRate("Need 500 cotton sarees by 30 Dec, best price 2800 per piece")).toBe(2800);
    expect(askedRate("500 sarees @2800")).toBe(2800);
    expect(askedRate("500 sarees @ ₹2,800")).toBe(2800);
    expect(askedRate("2800 per piece, 500 sarees")).toBe(2800);
    expect(askedRate("2800/pc for 500")).toBe(2800);
    expect(askedRate("can do 2800 each")).toBe(2800);
    expect(askedRate("rate 2800, 500 pcs")).toBe(2800);
    expect(askedRate("₹2,800 for 500 sarees")).toBe(2800);
    expect(askedRate("price: 2800")).toBe(2800);
    expect(askedRate("500 sarees 2800/-")).toBe(2800);
    expect(askedRate("500 sarees at 2800")).toBe(2800);
    expect(askedRate("2800 rs, 500 sarees")).toBe(2800);
    expect(askedRate("500 साड़ी 2800 रुपये")).toBe(2800);
  });

  it("does not take the quantity, a date, a phone or a UTR", () => {
    expect(askedRate("Need 500 cotton sarees by 30 Dec")).toBeNull();
    expect(askedRate("need 500 sarees by 30/12, call 9876543210")).toBeNull();
    expect(askedRate("paid, UTR 412345678901")).toBeNull();
    expect(askedRate("500 sarees at 30 Dec")).toBeNull();
    expect(askedRate("send @ 500 pcs")).toBeNull();
  });

  it("only 100 to 10 lakh rupees counts", () => {
    expect(askedRate("rate 50")).toBeNull();
    expect(askedRate("rate 5000000")).toBeNull();
    expect(askedRate("rate 1,00,000")).toBe(100000);
  });
});

describe("price and quantity stay apart", () => {
  it("askedQty never returns the price", () => {
    expect(askedQty("Need 500 cotton sarees by 30 Dec, best price 2800 per piece")).toBe(500);
    expect(askedQty("2800 per piece, 500 sarees")).toBe(500);
    expect(askedQty("rate 2800, 500 pcs by 30 Dec")).toBe(500);
    expect(askedQty("₹2,800 for 500 sarees")).toBe(500);
    expect(askedQty("at 2800 each, need 500")).toBe(500);
    expect(askedQty("2800/- 500 sarees")).toBe(500);
  });

  it("readOrderRules fills the target rate", () => {
    expect(readOrderRules("Need 500 cotton sarees by 30 Dec, best price 2800 per piece", CATALOG, NOW)).toEqual({
      productId: "sc",
      qty: 500,
      wantedBy: "2026-12-30",
      targetRate: 2800,
    });
  });

  it("mergeAsk trusts the model's rate only when the text says it", () => {
    const text = "Need 500 cotton sarees by 30 Dec, best price 2,800 per piece";
    const ai = { isOrder: true, productId: "sc", qty: 500, wantedBy: "2026-12-30", targetRate: 2800 };
    expect(mergeAsk(ai, text, CATALOG, NOW)?.targetRate).toBe(2800);
    expect(mergeAsk({ ...ai, targetRate: 2750 }, text, CATALOG, NOW)?.targetRate).toBe(2800);
    expect(mergeAsk({ ...ai, targetRate: 2750 }, "Need 500 cotton sarees by 30 Dec", CATALOG, NOW)?.targetRate).toBeNull();
    expect(mergeAsk({ ...ai, targetRate: null }, "500 sarees by 30 Dec, @2800", CATALOG, NOW)?.targetRate).toBe(2800);
  });

  it("mentionsNumber ignores commas and partial digits", () => {
    expect(mentionsNumber("₹2,950 ok", 2950)).toBe(true);
    expect(mentionsNumber("29500", 2950)).toBe(false);
    expect(mentionsNumber("२९५०", 2950)).toBe(true);
  });

  it("the model task asks for the target rate", () => {
    const task = orderAskTask("x", CATALOG, NOW);
    expect(task.system).toMatch(/targetRate/);
    expect(OrderAskSchema.safeParse({ isOrder: true, productId: "sc", qty: 5, wantedBy: null, targetRate: 2800 }).success).toBe(true);
  });
});

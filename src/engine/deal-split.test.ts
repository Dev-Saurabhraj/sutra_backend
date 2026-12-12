import { describe, expect, it } from "vitest";
import { dealPartners, dealSplit, parseDealPlan, type DealPlan } from "./deal-split.js";
import { dealPriceCheck, margin, type PriceCheck } from "./pricing.js";

// the rehearsal's deal: 400 sarees, 122 on Rohit's looms, 278 with five cluster weavers
const plan: DealPlan = {
  key: "WITH_CLUSTER", onTime: 400, deliverBy: "2027-01-30T00:00:00.000Z", floor: 3340, unitCost: 3003.92, // = (122 × 2708 + the partners' qty × rate) / 400
  sources: [
    { who: "OWN", maker: "Kushwaha Handloom", qty: 122, rate: 2708 },
    { who: "PARTNER", maker: "Vishwakarma Textiles", qty: 65, rate: 3150 },
    { who: "PARTNER", maker: "Bano Weaves", qty: 79, rate: 3100 },
    { who: "PARTNER", maker: "Sitaram Handloom", qty: 49, rate: 3160 },
    { who: "PARTNER", maker: "Kamla Bai Koli", qty: 30, rate: 3170 },
    { who: "PARTNER", maker: "Ramesh Weaving Centre", qty: 55, rate: 3120 },
  ],
};

describe("deal split before and after Accept", () => {
  it("before Accept comes from the agreed plan", () => {
    expect(dealSplit(400, [], plan)).toEqual({
      own: 122, cluster: 278, makers: 5, from: "plan",
      partners: [
        { maker: "Bano Weaves", qty: 79 }, { maker: "Vishwakarma Textiles", qty: 65 }, { maker: "Ramesh Weaving Centre", qty: 55 },
        { maker: "Sitaram Handloom", qty: 49 }, { maker: "Kamla Bai Koli", qty: 30 },
      ],
    });
  });

  it("after Accept the partners' work orders win", () => {
    const orders = [{ maker: "Bano Weaves", qty: 200, rate: 3100 }];
    expect(dealSplit(400, orders, plan)).toMatchObject({ own: 200, cluster: 200, makers: 1, from: "orders" });
  });

  it("own + cluster is always the order qty", () => {
    expect(dealSplit(100, [{ maker: "X", qty: 150, rate: 1 }], null)).toMatchObject({ own: 0, cluster: 100 });
  });

  it("own looms only (OWN_LATER) and not a deal", () => {
    const later: DealPlan = { ...plan, key: "OWN_LATER", sources: [{ who: "OWN", maker: "Kushwaha Handloom", qty: 400, rate: 2708 }] };
    expect(dealSplit(400, [], later)).toEqual({ own: 400, cluster: 0, makers: 0, from: "plan", partners: [] });
    expect(dealSplit(400, [], null)).toBeNull();
  });

  it("the margin before Accept is the deal's blended margin, not the own-loom one", () => {
    const own: PriceCheck = { rate: 3350, cost: { materials: 2008, labour: 700, total: 2708 }, margin: margin(3350, 2708), labourKnown: true };
    expect(own.margin.pct).toBe(19.2);
    const { partners } = dealPartners([], plan);
    const blended = dealPriceCheck(own, 400, partners);
    const dealPct = Math.round(((3350 - plan.unitCost) / 3350) * 1000) / 10;
    expect(Math.abs(blended.margin.pct - dealPct)).toBeLessThanOrEqual(0.1);
    expect(blended.partnerQty).toBe(278);
  });
});

describe("stored deal plan", () => {
  it("round-trips and rejects junk", () => {
    expect(parseDealPlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
    expect(parseDealPlan(null)).toBeNull();
    expect(parseDealPlan({ key: "WITH_CLUSTER" })).toBeNull();
    expect(parseDealPlan({ ...plan, sources: [{ who: "SOMEONE", maker: "x", qty: 1, rate: 1 }] })).toBeNull();
  });
});

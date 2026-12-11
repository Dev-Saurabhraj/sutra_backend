import { describe, expect, it } from "vitest";
import { dealPriceCheck, isDealMain, margin, type PriceCheck } from "./pricing.js";

const own = (rate: number, materials: number, labour: number): PriceCheck => ({
  rate, cost: { materials, labour, total: materials + labour }, margin: margin(rate, materials + labour), labourKnown: true,
});

describe("AG2 deal price check", () => {
  it("counts what the cluster weavers are paid, like the deal desk's blended cost", () => {
    // 218 own pieces at ₹2,700, 282 bought from partners at ₹3,220: blended (218×2700 + 282×3220) / 500 = 2993.28
    const p = dealPriceCheck(own(3380, 2000, 700), 500, [{ qty: 200, rate: 3220 }, { qty: 82, rate: 3220 }]);
    expect(p.cost.materials).toBe(872); // 2000 × 218/500
    expect(p.cost.labour).toBe(305.2);
    expect(p.cost.partners).toBe(1816.08); // 282 × 3220 / 500
    expect(p.cost.total).toBe(2993.28);
    expect(p.margin.pct).toBe(11.4);
    expect(p.margin.thin).toBe(false);
    expect(p.partnerQty).toBe(282);
  });

  it("leaves an order without partners as it was", () => {
    const o = own(3380, 2000, 700);
    expect(dealPriceCheck(o, 500, [])).toBe(o);
  });

  it("knows the main order of a deal from its partners", () => {
    expect(isDealMain({ code: "SUT-1227", parentCode: "DEAL-SUT-1227" })).toBe(true);
    expect(isDealMain({ code: "SUT-1228", parentCode: "DEAL-SUT-1227" })).toBe(false);
    expect(isDealMain({ code: "SUT-1200", parentCode: null })).toBe(false);
  });
});

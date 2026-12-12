import { describe, expect, it } from "vitest";
import { checkMinimumWage, minimumWageFor } from "./minimum-wages.js";

const dec = new Date("2026-12-12T06:00:00Z");
const chanderi = { state: "Madhya Pradesh", city: "Chanderi", industryKey: "handloom" };
const moradabad = { state: "Uttar Pradesh", city: "Moradabad", industryKey: "brass" };

describe("minimum wage table (L4)", () => {
  it("puts handloom and powerloom on MP's general rate: they are general employments, not the textiles schedule", () => {
    expect(minimumWageFor(chanderi, dec)?.perDay).toBe(484);
    expect(minimumWageFor({ ...chanderi, industryKey: "powerloom" }, dec)?.perDay).toBe(484);
    expect(minimumWageFor({ ...chanderi, industryKey: "pottery" }, dec)?.perDay).toBe(484);
  });

  it("uses MP's textiles & made-ups schedule for garments, apparel and footwear", () => {
    expect(minimumWageFor({ ...chanderi, industryKey: "garment" }, dec)?.perDay).toBe(421);
    expect(minimumWageFor({ ...chanderi, industryKey: "footwear" }, dec)?.perDay).toBe(421);
  });

  it("picks the UP area category by city, else the rest of the state", () => {
    expect(minimumWageFor(moradabad, dec)?.perDay).toBe(507.3);
    expect(minimumWageFor({ ...moradabad, city: "Ghaziabad" }, dec)?.perDay).toBe(533.98);
    expect(minimumWageFor({ ...moradabad, city: "Bhadohi" }, dec)?.perDay).toBe(481.93);
    // a textile unit in UP has no textile row → the general rate
    expect(minimumWageFor({ ...moradabad, industryKey: "handloom" }, dec)?.perDay).toBe(507.3);
  });

  it("says nothing for a state not in the table or before the rate starts", () => {
    expect(minimumWageFor({ state: "Karnataka", city: "Bengaluru", industryKey: "handloom" }, dec)).toBeNull();
    expect(minimumWageFor(chanderi, new Date("2026-09-15T00:00:00Z"))).toBeNull();
  });

  it("accepts short state names", () => {
    expect(minimumWageFor({ ...chanderi, state: " mp " }, dec)?.perDay).toBe(484);
  });
});

describe("minimum wage check", () => {
  const rule = minimumWageFor(chanderi, dec);

  it("warns when a day rate is below the minimum, with the gap and source", () => {
    const c = checkMinimumWage({ wageType: "DAILY", rate: 350 }, rule);
    expect(c).toMatchObject({ minPerDay: 484, workerPerDay: 350, shortBy: 134 });
    expect(c?.sourceUrl).toMatch(/^https:\/\//);
    expect(c?.textEn).toContain("check with your labour office");
  });

  it("turns a monthly salary into a day rate over 26 days", () => {
    expect(checkMinimumWage({ wageType: "MONTHLY", rate: 9100 }, rule)?.workerPerDay).toBe(350);
    expect(checkMinimumWage({ wageType: "MONTHLY", rate: 11000 }, rule)?.workerPerDay).toBeCloseTo(423.08, 1);
    expect(checkMinimumWage({ wageType: "MONTHLY", rate: 12600 }, rule)).toBeNull();
  });

  it("is quiet at or above the minimum, for piece rates, and with no rule", () => {
    expect(checkMinimumWage({ wageType: "DAILY", rate: 484 }, rule)).toBeNull();
    expect(checkMinimumWage({ wageType: "PIECE", rate: 50 }, rule)).toBeNull();
    expect(checkMinimumWage({ wageType: "DAILY", rate: 100 }, null)).toBeNull();
  });
});

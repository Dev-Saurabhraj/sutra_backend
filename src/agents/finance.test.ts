import { describe, expect, it } from "vitest";
import { THIN_MARGIN } from "../engine/pricing.js";
import { advancePct } from "./finance.agent.js";

describe("advancePct", () => {
  it("a thin margin asks half up front, whatever the size", () => {
    expect(advancePct(5_000, THIN_MARGIN - 0.01)).toBe(50);
    expect(advancePct(500_000, 0)).toBe(50);
  });

  it("a big order with a healthy margin asks 30%", () => {
    expect(advancePct(100_000, THIN_MARGIN)).toBe(30);
    expect(advancePct(1_600_000, 0.4)).toBe(30);
  });

  it("a small order with a healthy margin asks 20%", () => {
    expect(advancePct(99_999, THIN_MARGIN)).toBe(20);
    expect(advancePct(8_500, 0.4)).toBe(20);
  });
});

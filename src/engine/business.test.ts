import { describe, expect, it } from "vitest";
import { briefLines, briefText, istMorning, type BriefFacts } from "./brief.js";
import { changePct, profitReport } from "./profit.js";
import { purchasePlan, supplierOrderMessage } from "./purchase-plan.js";
import type { MaterialHealth } from "./reorder.js";

describe("profit (K3)", () => {
  it("sales minus material, wages and running costs, with where the money goes", () => {
    const r = profitReport({ sales: 100_000, materials: 42_000, wages: 23_000, expenses: { RENT: 6000, ELECTRICITY: 1850, OTHER: 0 } });
    expect(r.expenses).toEqual([{ kind: "RENT", amount: 6000 }, { kind: "ELECTRICITY", amount: 1850 }]);
    expect(r.expensesTotal).toBe(7850);
    expect(r.costs).toBe(72_850);
    expect(r.profit).toBe(27_150);
    expect(r.marginPct).toBe(27.2);
    expect(r.shares).toEqual({ materials: 42, wages: 23, expenses: 7.9, profit: 27.2 });
  });

  it("a month with costs and no sales is a loss, with no margin to show", () => {
    const r = profitReport({ sales: 0, materials: 5000, wages: 0, expenses: { RENT: 6000 } });
    expect(r.profit).toBe(-11_000);
    expect(r.marginPct).toBeNull();
    expect(r.shares).toBeNull();
  });

  it("change against last month", () => {
    expect(changePct(110, 100)).toBe(10);
    expect(changePct(-50, 100)).toBe(-150);
    expect(changePct(50, -100)).toBe(150);
    expect(changePct(50, 0)).toBeNull();
  });
});

const mat = (o: Partial<MaterialHealth>): MaterialHealth => ({
  id: "m", name: "Zari", nameHi: "ज़री", unit: "kg", stock: 1, costPerUnit: 9200, stockValue: 9200, usagePerDay: 0.1, daysLeft: 10,
  leadTimeDays: 5, status: "LOW", reorderBy: null, suggestedQty: 3, supplier: { id: "s1", name: "Mahalaxmi Zari", phone: "+919800000099", leadTimeDays: 5 },
  ...o,
});

describe("purchase plan (A2)", () => {
  it("groups low materials by supplier, critical suppliers first, and skips what is fine", () => {
    const plan = purchasePlan([
      mat({ id: "zari" }),
      mat({ id: "silk", name: "Silk", costPerUnit: 5600, suggestedQty: 2, status: "CRITICAL", supplier: { id: "s2", name: "Surat Silk", phone: "1", leadTimeDays: 6 } }),
      mat({ id: "cotton", name: "Cotton", costPerUnit: 460, suggestedQty: 10, supplier: { id: "s1", name: "Mahalaxmi Zari", phone: "1", leadTimeDays: 5 } }),
      mat({ id: "ok", status: "OK" }),
      mat({ id: "orphan", supplier: null }),
    ]);
    expect(plan.suppliers.map((s) => s.supplier.id)).toEqual(["s2", "s1"]);
    expect(plan.suppliers[1]!.lines.map((l) => l.materialId)).toEqual(["zari", "cotton"]);
    expect(plan.suppliers[1]!.total).toBe(9200 * 3 + 460 * 10);
    expect(plan.withoutSupplier.map((l) => l.materialId)).toEqual(["orphan"]);
    expect(plan.total).toBe(11_200 + 32_200);
  });

  it("writes one order message with every line", () => {
    const msg = supplierOrderMessage({ supplierName: "Ramesh", business: "Kushwaha Handloom", city: "Chanderi", leadTimeDays: 5, lines: [{ name: "Zari", qty: 3, unit: "kg" }, { name: "Cotton", qty: 10, unit: "kg" }] });
    expect(msg).toContain("1. Zari: 3 kg");
    expect(msg).toContain("2. Cotton: 10 kg");
    expect(msg).toContain("5 din");
  });
});

describe("morning summary (A1)", () => {
  const facts: BriefFacts = {
    firstName: "Rohit", yesterdaySales: 12_800, yesterdayInvoices: 2, yesterdayExpenses: 0, toReceive: 50_000, overdueReceive: 21_000, overdueCount: 2,
    lowMaterials: ["Zari"], lowMaterialsHi: ["ज़री"], newRequests: 1, wagesOverdue: 0, monthProfit: 18_400, monthLabel: "Dec 2026",
  };

  it("says only what matters, each line opening its screen", () => {
    const lines = briefLines(facts);
    expect(lines.map((l) => l.kind)).toEqual(["SALES", "ORDERS", "COLLECT", "STOCK", "PROFIT"]);
    expect(lines.find((l) => l.kind === "STOCK")!.route).toBe("/purchase-plan");
    const { hi, en } = briefText(facts);
    expect(hi).toContain("सुप्रभात Rohit जी");
    expect(en).toContain("overdue from 2 customers");
  });

  it("a quiet day is short, and a loss is said plainly", () => {
    const lines = briefLines({ ...facts, yesterdaySales: 0, toReceive: 0, overdueCount: 0, lowMaterials: [], lowMaterialsHi: [], newRequests: 0, monthProfit: -3000 });
    expect(lines.map((l) => l.kind)).toEqual(["SALES", "PROFIT"]);
    expect(lines[1]!.en).toContain("in loss");
  });

  it("goes out after 8 AM in India", () => {
    expect(istMorning(new Date("2026-12-09T02:00:00Z"))).toEqual({ day: "2026-12-09", due: false }); // 7:30 IST
    expect(istMorning(new Date("2026-12-09T02:30:00Z"))).toEqual({ day: "2026-12-09", due: true }); // 8:00 IST
    expect(istMorning(new Date("2026-12-09T19:00:00Z")).day).toBe("2026-12-10"); // 00:30 IST next day
  });
});

describe("running costs by voice (K2)", async () => {
  const { parseActions } = await import("../ai/rule-voice-parser.js");
  const ctx = { products: [{ id: "p1", name: "Saree", nameHi: "साड़ी" }], materials: [], workers: [{ id: "w1", name: "Salim Ansari" }] };

  it("a cost head plus an amount is an expense, in Hinglish or Hindi", () => {
    expect(parseActions("bijli ka 1850 diya", ctx)).toEqual([{ kind: "EXPENSE", productId: "", materialId: "", qty: 0, amount: 1850, party: "ELECTRICITY", guessed: false, itemWords: "" }]);
    expect(parseActions("दुकान का किराया 6000 दिया", ctx)[0]!.party).toBe("RENT");
    expect(parseActions("jaipur parcel ka bhada 400 diya", ctx)[0]!.party).toBe("TRANSPORT");
  });

  it("wages and supplier payments are not mistaken for costs", () => {
    expect(parseActions("salim ko 2000 diye", ctx)[0]!.kind).toBe("WAGE_PAID");
    expect(parseActions("surat wale ko 8000 rupaye diye", ctx)[0]!.kind).toBe("PAYMENT_MADE");
    expect(parseActions("aaj 6 saree bani, bijli ka 1200 diya", ctx).map((a) => a.kind)).toEqual(["PRODUCE", "EXPENSE"]);
  });
});

// Purchase plan (A2): every material that will run out, grouped by the supplier who sends it,
// so the owner approves one order per supplier instead of chasing each material. Pure.
import { round2 } from "../shared/money.js";
import type { MaterialHealth, SupplierRef } from "./reorder.js";

export type PlanLine = { materialId: string; name: string; nameHi: string; unit: string; qty: number; rate: number; amount: number; daysLeft: number | null; status: "CRITICAL" | "LOW" };

export type SupplierPlan = { supplier: SupplierRef; lines: PlanLine[]; total: number; critical: boolean };

export type PurchasePlan = {
  suppliers: SupplierPlan[];
  /** Low materials nobody supplies yet: the owner must add a supplier first. */
  withoutSupplier: PlanLine[];
  total: number;
};

export function purchasePlan(health: MaterialHealth[]): PurchasePlan {
  const bySupplier = new Map<string, SupplierPlan>();
  const withoutSupplier: PlanLine[] = [];
  for (const m of health) {
    if (m.status === "OK" || m.suggestedQty <= 0) continue;
    const line: PlanLine = {
      materialId: m.id, name: m.name, nameHi: m.nameHi, unit: m.unit, qty: m.suggestedQty, rate: m.costPerUnit,
      amount: round2(m.suggestedQty * m.costPerUnit), daysLeft: m.daysLeft, status: m.status,
    };
    if (!m.supplier) {
      withoutSupplier.push(line);
      continue;
    }
    const plan = bySupplier.get(m.supplier.id) ?? { supplier: m.supplier, lines: [], total: 0, critical: false };
    plan.lines.push(line);
    plan.total = round2(plan.total + line.amount);
    plan.critical ||= m.status === "CRITICAL";
    bySupplier.set(m.supplier.id, plan);
  }
  const suppliers = [...bySupplier.values()].sort((a, b) => Number(b.critical) - Number(a.critical) || b.total - a.total);
  return { suppliers, withoutSupplier, total: round2(suppliers.reduce((a, s) => a + s.total, 0)) };
}

/** One polite Hinglish order message listing every line (WhatsApp click-to-chat, RULES C3). */
export function supplierOrderMessage(p: { supplierName: string; business: string; city: string; leadTimeDays: number; lines: { name: string; qty: number; unit: string }[] }): string {
  const items = p.lines.map((l, i) => `${i + 1}. ${l.name}: ${l.qty} ${l.unit}`).join("\n");
  return `Namaste ${p.supplierName} ji, ${p.business} (${p.city}) se order:\n${items}\nKripya ${p.leadTimeDays} din mein bhejein aur bill saath bhejein. Dhanyavaad. (Sutra se bheja gaya)`;
}

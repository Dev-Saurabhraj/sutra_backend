// A month's profit the way a small owner counts it: money from sales, minus what was bought, paid to workers
// and spent on running the place. Pure: the caller loads the totals.
import { round2 } from "../shared/money.js";

export const EXPENSE_KINDS = ["RENT", "ELECTRICITY", "TRANSPORT", "REPAIR", "PACKING", "PHONE", "INTEREST", "OTHER"] as const;
export type ExpenseKind = (typeof EXPENSE_KINDS)[number];

export type ProfitInputs = {
  /** Taxable value of sales invoices (GST is the government's money, not income). */
  sales: number;
  /** Taxable value of purchase bills (material bought this month). */
  materials: number;
  /** Wages earned by workers this month (whether paid yet or not). */
  wages: number;
  expenses: Partial<Record<ExpenseKind, number>>;
};

export type ProfitReport = {
  sales: number;
  materials: number;
  wages: number;
  expenses: { kind: ExpenseKind; amount: number }[];
  expensesTotal: number;
  costs: number;
  profit: number;
  /** Profit as a share of sales, in percent with one decimal; null when nothing was sold. */
  marginPct: number | null;
  /** Each cost as a share of sales: where the money goes. */
  shares: { materials: number; wages: number; expenses: number; profit: number } | null;
};

export function profitReport(i: ProfitInputs): ProfitReport {
  const expenses = EXPENSE_KINDS.map((kind) => ({ kind, amount: round2(i.expenses[kind] ?? 0) }))
    .filter((e) => e.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const expensesTotal = round2(expenses.reduce((a, e) => a + e.amount, 0));
  const costs = round2(i.materials + i.wages + expensesTotal);
  const profit = round2(i.sales - costs);
  const pct = (n: number) => Math.round((n / i.sales) * 1000) / 10;
  return {
    sales: round2(i.sales),
    materials: round2(i.materials),
    wages: round2(i.wages),
    expenses,
    expensesTotal,
    costs,
    profit,
    marginPct: i.sales > 0 ? pct(profit) : null,
    shares: i.sales > 0 ? { materials: pct(i.materials), wages: pct(i.wages), expenses: pct(expensesTotal), profit: pct(profit) } : null,
  };
}

/** Change against last month, in percent; null when last month had nothing to compare with. */
export function changePct(now: number, before: number): number | null {
  if (Math.abs(before) < 0.01) return null;
  return Math.round(((now - before) / Math.abs(before)) * 1000) / 10;
}

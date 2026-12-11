import type { EntrySource, ExpenseKind, PaymentMode } from "@prisma/client";
import { AppError } from "../../core/errors.js";
import type { Repositories } from "../../data/unit-of-work.js";
import type { MoneyTotals } from "./expense.repository.js";
import { changePct, profitReport } from "../../engine/profit.js";
import { round2 } from "../../shared/money.js";
import type { Clock } from "../../shared/time.js";
import { currentMonthKey, monthPeriod, recentPeriods } from "../gst/gst-period.js";
import { istDate } from "../labour/wages.js";

export type NewExpenseInput = { kind: ExpenseKind; amount: number; note?: string; paidOn?: Date; mode?: PaymentMode };

/** Hindi names for the cost heads, shared by the voice handler and the app's labels. */
export const EXPENSE_NAMES: Record<ExpenseKind, { en: string; hi: string }> = {
  RENT: { en: "Rent", hi: "किराया" },
  ELECTRICITY: { en: "Electricity", hi: "बिजली" },
  TRANSPORT: { en: "Transport", hi: "भाड़ा" },
  REPAIR: { en: "Repairs", hi: "मरम्मत" },
  PACKING: { en: "Packing", hi: "पैकिंग" },
  PHONE: { en: "Phone and internet", hi: "फ़ोन" },
  INTEREST: { en: "Loan interest", hi: "ब्याज" },
  OTHER: { en: "Other", hi: "अन्य" },
};

/** A month as both the IST instants (for timestamps) and the calendar days (for date columns). */
export function monthRange(key: string) {
  const p = monthPeriod(key);
  const [y, m] = key.split("-").map(Number) as [number, number];
  return { ...p, fromDay: new Date(Date.UTC(y, m - 1, 1)), toDay: new Date(Date.UTC(y, m, 1)) };
}

export function previousMonthKey(key: string): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Running costs (K2) and the month's profit (K3). */
export class ExpenseService {
  constructor(
    private readonly repos: Repositories,
    private readonly clock: Clock,
  ) {}

  async add(producerId: string, input: NewExpenseInput, source: EntrySource = "APP") {
    const today = istDate(this.clock.now());
    const paidOn = input.paidOn ?? today;
    if (paidOn.getTime() > today.getTime()) throw AppError.badRequest("FUTURE_DATE", "This date has not come yet");
    const expense = await this.repos.expenses.create({
      producerId, kind: input.kind, amount: round2(input.amount), note: input.note?.trim() || null, paidOn, mode: input.mode ?? "CASH", source,
    });
    return { expense, name: EXPENSE_NAMES[input.kind] };
  }

  async list(producerId: string, monthKey?: string) {
    const month = monthRange(monthKey ?? currentMonthKey(this.clock.now()));
    const expenses = await this.repos.expenses.list(producerId, month.fromDay, month.toDay);
    return { month: { key: month.key, label: month.label }, expenses, total: round2(expenses.reduce((a, e) => a + e.amount, 0)) };
  }

  async remove(producerId: string, id: string) {
    if (!(await this.repos.expenses.remove(producerId, id))) throw AppError.notFound("Expense");
    return { removed: true };
  }

  /** This month (or the one asked for) against the month before. */
  async profit(producerId: string, monthKey?: string) {
    const now = this.clock.now();
    const key = monthKey ?? currentMonthKey(now);
    const month = monthRange(key);
    const before = monthRange(previousMonthKey(key));
    const producer = await this.repos.producers.findProfile(producerId);
    if (!producer) throw AppError.notFound("Producer");
    // Makers: the material inside the goods sold this month. Buying stock, or making goods that sit on the shelf,
    // is not a loss. Traders keep no recipe, so what they bought stands in for what they sold.
    const basis = producer.businessKind === "TRADER" ? ("BOUGHT" as const) : ("IN_SOLD" as const);
    const inputs = (t: MoneyTotals) => ({ sales: t.sales, materials: basis === "IN_SOLD" ? t.materialsInSold : t.materialsBought, wages: t.wages, expenses: t.expenses });
    const [cur, prev] = await Promise.all([
      this.repos.expenses.totals(producerId, month.from, month.to, month.fromDay, month.toDay),
      this.repos.expenses.totals(producerId, before.from, before.to, before.fromDay, before.toDay),
    ]);
    const report = profitReport(inputs(cur));
    const last = profitReport(inputs(prev));
    return {
      month: { key: month.key, label: month.label },
      months: recentPeriods(now).months,
      inProgress: now >= month.from && now < month.to,
      invoices: cur.invoices,
      materialBasis: basis,
      materialsBought: cur.materialsBought,
      ...report,
      previous: { label: before.label, sales: last.sales, profit: last.profit },
      change: { sales: changePct(report.sales, last.sales), profit: changePct(report.profit, last.profit) },
    };
  }
}

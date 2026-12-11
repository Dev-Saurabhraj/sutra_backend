import type { EntrySource, ExpenseKind, PaymentMode } from "@prisma/client";
import { num, type DbClient } from "../../core/db.js";

export type ExpenseRow = { id: string; kind: ExpenseKind; amount: number; note: string | null; paidOn: Date; mode: PaymentMode; source: EntrySource; createdAt: Date };

export type NewExpense = { producerId: string; kind: ExpenseKind; amount: number; note?: string | null; paidOn: Date; mode: PaymentMode; source: EntrySource };

/** The totals a month's profit is made of, from every table that holds money. */
export type MoneyTotals = {
  sales: number;
  invoices: number;
  /** Purchase bills (cash out for material). */
  materialsBought: number;
  /** Material inside the goods sold (recipe × today's rates): the cost of what earned the sales. */
  materialsInSold: number;
  wages: number;
  expenses: Partial<Record<ExpenseKind, number>>;
};

export class ExpenseRepository {
  constructor(private readonly db: DbClient) {}

  async create(data: NewExpense): Promise<ExpenseRow> {
    return toRow(await this.db.expense.create({ data }));
  }

  async list(producerId: string, from: Date, to: Date): Promise<ExpenseRow[]> {
    const rows = await this.db.expense.findMany({ where: { producerId, paidOn: { gte: from, lt: to } }, orderBy: [{ paidOn: "desc" }, { createdAt: "desc" }], take: 300 });
    return rows.map(toRow);
  }

  async remove(producerId: string, id: string): Promise<boolean> {
    const r = await this.db.expense.deleteMany({ where: { id, producerId } });
    return r.count === 1;
  }

  /**
   * Sales and purchases by bill date, wages by the day they were earned, costs by the day they were paid.
   * `paidOn` and `WorkEntry.date` are calendar dates, so they compare against the IST day, not the UTC instant.
   */
  async totals(producerId: string, from: Date, to: Date, fromDay: Date, toDay: Date): Promise<MoneyTotals> {
    const [sales, purchases, wages, costs, sold] = await Promise.all([
      this.db.invoice.aggregate({ where: { producerId, kind: { in: ["TAX", "BILL_OF_SUPPLY"] }, issuedAt: { gte: from, lt: to } }, _sum: { taxable: true }, _count: true }),
      this.db.purchase.aggregate({ where: { producerId, billDate: { gte: from, lt: to } }, _sum: { taxable: true } }),
      this.db.workEntry.aggregate({ where: { producerId, date: { gte: fromDay, lt: toDay } }, _sum: { amount: true } }),
      this.db.expense.groupBy({ by: ["kind"], where: { producerId, paidOn: { gte: fromDay, lt: toDay } }, _sum: { amount: true } }),
      this.db.stockMovement.groupBy({ by: ["productId"], where: { producerId, kind: "SALE", productId: { not: null }, createdAt: { gte: from, lt: to } }, _sum: { qty: true } }),
    ]);
    const recipes = sold.length
      ? await this.db.recipeItem.findMany({ where: { productId: { in: sold.map((u) => u.productId!) } }, select: { productId: true, qtyPerUnit: true, material: { select: { costPerUnit: true } } } })
      : [];
    const unitCost = new Map<string, number>();
    for (const r of recipes) unitCost.set(r.productId, (unitCost.get(r.productId) ?? 0) + num(r.qtyPerUnit) * num(r.material.costPerUnit));
    return {
      sales: num(sales._sum.taxable),
      invoices: sales._count,
      materialsBought: num(purchases._sum.taxable),
      materialsInSold: sold.reduce((a, u) => a + Math.abs(num(u._sum.qty)) * (unitCost.get(u.productId!) ?? 0), 0),
      wages: num(wages._sum.amount),
      expenses: Object.fromEntries(costs.map((c) => [c.kind, num(c._sum.amount)])),
    };
  }
}

function toRow(r: { id: string; kind: ExpenseKind; amount: unknown; note: string | null; paidOn: Date; mode: PaymentMode; source: EntrySource; createdAt: Date }): ExpenseRow {
  return { id: r.id, kind: r.kind, amount: Number(r.amount), note: r.note, paidOn: r.paidOn, mode: r.mode, source: r.source, createdAt: r.createdAt };
}

import { Router } from "express";
import { z } from "zod";
import { producerIdOf } from "../../core/http/authenticate.js";
import { parse } from "../../core/http/validate.js";
import { EXPENSE_KINDS } from "../../engine/profit.js";
import type { ExpenseService } from "./expense.service.js";

const Month = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/, "Use YYYY-MM").optional() });
const NewExpense = z.object({
  kind: z.enum(EXPENSE_KINDS),
  amount: z.number().positive().max(10_000_000),
  note: z.string().trim().max(120).optional(),
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").transform((s) => new Date(`${s}T00:00:00.000Z`)).optional(),
  mode: z.enum(["CASH", "UPI", "BANK"]).optional(),
});
const IdParam = z.object({ id: z.string().min(1).max(40) });

/** K2 running costs and K3 profit. */
export function expenseRouter(expenses: ExpenseService): Router {
  const r = Router();
  r.get("/expenses", async (req, res) => res.json(await expenses.list(producerIdOf(req), parse(Month, req.query).month)));
  r.post("/expenses", async (req, res) => res.status(201).json(await expenses.add(producerIdOf(req), parse(NewExpense, req.body))));
  r.delete("/expenses/:id", async (req, res) => res.json(await expenses.remove(producerIdOf(req), parse(IdParam, req.params).id)));
  r.get("/profit", async (req, res) => res.json(await expenses.profit(producerIdOf(req), parse(Month, req.query).month)));
  return r;
}

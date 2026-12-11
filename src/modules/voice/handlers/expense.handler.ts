import type { ExpenseKind } from "@prisma/client";
import type { VoiceAction } from "../../../ai/voice-parser.js";
import { EXPENSE_KINDS } from "../../../engine/profit.js";
import { inr, round2 } from "../../../shared/money.js";
import { EXPENSE_NAMES } from "../../expenses/expense.service.js";
import { istDate } from "../../labour/wages.js";
import type { ActionResult, ActionView, ExecuteContext, VoiceActionHandler } from "./types.js";

const headOf = (a: VoiceAction): ExpenseKind => ((EXPENSE_KINDS as readonly string[]).includes(a.party) ? (a.party as ExpenseKind) : "OTHER");

/** K2: "bijli ka 1200 diya" → a running cost, so the month's profit counts it. */
export class ExpenseHandler implements VoiceActionHandler {
  readonly kind = "EXPENSE" as const;

  isValid(a: VoiceAction): boolean {
    return a.amount > 0;
  }

  async describe(a: VoiceAction): Promise<ActionView> {
    const name = EXPENSE_NAMES[headOf(a)];
    return {
      label: `${name.en}: ${inr(a.amount)} spent`,
      labelHi: `${name.hi}: ${inr(a.amount)} ख़र्च`,
      effect: "Counted in this month's profit",
      effectHi: "इस महीने के मुनाफ़े में गिना जाएगा",
    };
  }

  async execute(a: VoiceAction, { repos, producer, now, transcript }: ExecuteContext): Promise<ActionResult> {
    const kind = headOf(a);
    await repos.expenses.create({ producerId: producer.id, kind, amount: round2(a.amount), note: transcript.slice(0, 120), paidOn: istDate(now), mode: "CASH", source: "VOICE" });
    const name = EXPENSE_NAMES[kind];
    return { text: `${name.en} ${inr(a.amount)} written down`, textHi: `${name.hi} ${inr(a.amount)} लिख लिया` };
  }
}

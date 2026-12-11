import { AppError } from "../../core/errors.js";
import type { Logger } from "../../core/logger.js";
import type { Repositories } from "../../data/unit-of-work.js";
import { briefLines, briefText, istMorning } from "../../engine/brief.js";
import { DAY_MS, type Clock } from "../../shared/time.js";
import type { ExpenseService } from "../expenses/expense.service.js";
import type { LabourService } from "../labour/labour.service.js";
import { istDate } from "../labour/wages.js";
import type { StockService } from "../stock/stock.service.js";

const IST_MS = 5.5 * 3_600_000;
export const briefTitle = (day: string) => `Morning summary · ${day}`;

/** A1: the business manager's morning summary. Read on demand, and raised as an in-app alert at 8 AM IST. */
export class BriefService {
  constructor(
    private readonly repos: Repositories,
    private readonly stock: StockService,
    private readonly labour: LabourService,
    private readonly expenses: ExpenseService,
    private readonly clock: Clock,
  ) {}

  async today(producerId: string) {
    const now = this.clock.now();
    const producer = await this.repos.producers.findProfile(producerId);
    if (!producer) throw AppError.notFound("Producer");

    // yesterday, as an Indian calendar day
    const todayDay = istDate(now);
    const yesterdayDay = new Date(todayDay.getTime() - DAY_MS);
    const yesterdayFrom = new Date(yesterdayDay.getTime() - IST_MS);

    const [yesterday, open, health, newRequests, team, profit] = await Promise.all([
      this.repos.expenses.totals(producerId, yesterdayFrom, new Date(yesterdayFrom.getTime() + DAY_MS), yesterdayDay, todayDay),
      this.repos.khata.list(producerId, false),
      this.stock.health(producerId),
      this.repos.orders.countByStatus(producerId, ["QUOTED"]),
      this.labour.summary(producerId),
      this.expenses.profit(producerId),
    ]);
    const receive = open.filter((e) => e.direction === "RECEIVE");
    const overdue = receive.filter((e) => e.dueDate && e.dueDate < now);
    const low = health.filter((m) => m.status !== "OK");

    const facts = {
      firstName: producer.name.replace(/^(Mohd\.|Md\.)\s*/, "").split(" ")[0] ?? producer.name,
      yesterdaySales: yesterday.sales,
      yesterdayInvoices: yesterday.invoices,
      yesterdayExpenses: Object.values(yesterday.expenses).reduce((a, n) => a + (n ?? 0), 0),
      toReceive: receive.reduce((a, e) => a + e.amount, 0),
      overdueReceive: overdue.reduce((a, e) => a + e.amount, 0),
      overdueCount: new Set(overdue.map((e) => e.party)).size,
      lowMaterials: low.map((m) => m.name),
      lowMaterialsHi: low.map((m) => m.nameHi),
      newRequests,
      wagesOverdue: team.totals.overdue,
      monthProfit: profit.profit,
      monthLabel: profit.month.label,
    };
    const lines = briefLines(facts);
    const text = briefText(facts, lines);
    return {
      day: istMorning(now).day,
      lines,
      ...text,
      // wa.me with no number lets the owner pick who gets it (a partner, a son, the CA)
      shareUrl: { hi: `https://wa.me/?text=${encodeURIComponent(text.hi)}`, en: `https://wa.me/?text=${encodeURIComponent(text.en)}` },
    };
  }

  /** Raise today's summary alert for every business that hasn't had one. Safe to call again: one per day. */
  async deliverAll(logger?: Logger): Promise<number> {
    const { day, due } = istMorning(this.clock.now());
    if (!due) return 0;
    let sent = 0;
    for (const producerId of await this.repos.producers.onboardedIds()) {
      try {
        if (await this.repos.alerts.exists(producerId, "INFO", briefTitle(day))) continue;
        const b = await this.today(producerId);
        await this.repos.alerts.create({
          producerId, kind: "INFO", route: "/brief", title: briefTitle(day), titleHi: `सुबह का हिसाब · ${day}`,
          body: b.en.slice(0, 480), bodyHi: b.hi.slice(0, 480),
        });
        sent++;
      } catch (err) {
        // one broken account must not stop everyone else's summary
        logger?.warn({ err, producerId }, "morning summary failed for one business");
      }
    }
    return sent;
  }
}

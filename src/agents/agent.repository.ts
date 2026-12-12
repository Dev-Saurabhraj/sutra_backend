import type { PrismaClient } from "@prisma/client";
import { DESK_AGENTS, type DeskOrder, type DeskStep, type DeskThread } from "./desk-view.js";

export type AgentName = "ORCHESTRATOR" | "SALES" | "PRODUCTION" | "INVENTORY" | "FINANCE";
export type ThreadStatus = "RUNNING" | "WAITING" | "DONE" | "FAILED";

export type ThreadRow = { id: string; producerId: string; buyerId: string | null; buyerPhone: string | null; orderCode: string | null; status: string; waitingFor: string | null; updatedAt?: Date };
export type StepRow = { id: string; threadId: string; agent: string; action: string; detail: string; brain: string | null; createdAt: Date; orderCode: string | null };
export type CatalogItem = { id: string; name: string; nameHi: string; category: string; price: number; stock: number };

/** The only agent code that touches Prisma (RULES A1.1). */
export class AgentRepository {
  constructor(private readonly db: PrismaClient) {}

  createThread(data: { id: string; producerId: string; buyerId: string | null; buyerPhone: string }) {
    return this.db.agentThread.create({ data });
  }

  updateThread(id: string, data: Partial<{ orderCode: string | null; buyerId: string | null; status: ThreadStatus; waitingFor: string | null }>) {
    return this.db.agentThread.update({ where: { id }, data });
  }

  threadById(id: string): Promise<ThreadRow | null> {
    return this.db.agentThread.findUnique({ where: { id } });
  }

  threadByOrder(orderCode: string): Promise<ThreadRow | null> {
    return this.db.agentThread.findUnique({ where: { orderCode } });
  }

  /** The buyer's most recent order still being looked after, if any. */
  activeThreadForBuyer(producerId: string, buyerPhone: string): Promise<ThreadRow | null> {
    return this.db.agentThread.findFirst({
      where: { producerId, buyerPhone, status: { in: ["WAITING", "RUNNING"] }, orderCode: { not: null } },
      orderBy: { createdAt: "desc" },
    });
  }

  waitingThreads(producerId: string): Promise<ThreadRow[]> {
    return this.db.agentThread.findMany({ where: { producerId, status: "WAITING", orderCode: { not: null } } });
  }

  addStep(data: { threadId: string; producerId: string; agent: AgentName; action: string; detail: string; brain?: string | null }) {
    return this.db.agentStep.create({ data: { ...data, brain: data.brain ?? null } });
  }

  async stepsAfter(after: Date, limit = 200): Promise<StepRow[]> {
    const rows = await this.db.agentStep.findMany({
      where: { createdAt: { gt: after } }, orderBy: { createdAt: "asc" }, take: limit, include: { thread: { select: { orderCode: true } } },
    });
    return rows.map(({ thread, producerId: _p, ...s }) => ({ ...s, orderCode: thread.orderCode }));
  }

  /** AG3: the business's agent orders, last touched first, for the home page's AI team card. */
  async deskThreads(producerId: string, take = 20): Promise<DeskThread[]> {
    const rows = await this.db.agentThread.findMany({
      where: { producerId, orderCode: { not: null } }, orderBy: { updatedAt: "desc" }, take,
      select: { orderCode: true, status: true, waitingFor: true, updatedAt: true },
    });
    return rows.map((t) => ({ ...t, orderCode: t.orderCode ?? "" }));
  }

  /** AG3: each agent's latest step at this business (one indexed lookup per agent). */
  async lastStepByAgent(producerId: string): Promise<Partial<Record<string, { action: string; at: Date }>>> {
    const rows = await Promise.all(DESK_AGENTS.map((agent) =>
      this.db.agentStep.findFirst({ where: { producerId, agent }, orderBy: { createdAt: "desc" }, select: { action: true, createdAt: true } })));
    return Object.fromEntries(DESK_AGENTS.flatMap((agent, i) => {
      const r = rows[i];
      return r ? [[agent, { action: r.action, at: r.createdAt }]] : [];
    }));
  }

  /** AG3: an order's latest steps, oldest first. */
  async orderSteps(producerId: string, orderCode: string, take: number): Promise<DeskStep[]> {
    const rows = await this.db.agentStep.findMany({
      where: { producerId, thread: { orderCode } }, orderBy: { createdAt: "desc" }, take,
      select: { id: true, agent: true, action: true, brain: true, createdAt: true },
    });
    return rows.reverse().map(({ createdAt, ...s }) => ({ ...s, at: createdAt }));
  }

  /** AG3: the few order facts the card names: who, how many, what. */
  async deskOrder(producerId: string, code: string): Promise<DeskOrder | null> {
    const o = await this.db.order.findFirst({
      where: { producerId, code },
      select: { code: true, qty: true, status: true, buyer: { select: { business: true } }, product: { select: { name: true, nameHi: true } } },
    });
    return o ? { code: o.code, qty: o.qty, status: o.status, buyer: o.buyer?.business ?? null, product: o.product.name, productHi: o.product.nameHi } : null;
  }

  /** What the business sells, for matching a buyer's words to a product. */
  async catalog(producerId: string): Promise<CatalogItem[]> {
    const rows = await this.db.product.findMany({
      where: { producerId, published: true }, select: { id: true, name: true, nameHi: true, category: true, price: true, stock: true }, orderBy: { name: "asc" },
    });
    return rows.map((r) => ({ ...r, price: Number(r.price) }));
  }

  buyerByPhone(phone: string) {
    return this.db.buyer.findFirst({ where: { phone }, select: { id: true, name: true, business: true, city: true, state: true } });
  }

  /** A first-time WhatsApp buyer becomes one of the business's own clients, in its own state until they say otherwise. */
  createBuyer(data: { producerId: string; phone: string; name: string; city: string; state: string }) {
    return this.db.buyer.create({ data: { ...data, business: data.name, gstin: null }, select: { id: true, name: true, business: true, city: true, state: true } });
  }

  producerIdByPhone(phone: string) {
    return this.db.producer.findFirst({ where: { phone }, select: { id: true } }).then((p) => p?.id ?? null);
  }

  ledgerInvoiceNo(producerId: string, entryId: string) {
    return this.db.ledgerEntry.findFirst({ where: { id: entryId, producerId }, select: { invoiceNo: true } }).then((e) => e?.invoiceNo ?? null);
  }

  /**
   * The order a UPI reference (UTR) was already given for at this business, if any: an advance on an order, or a
   * payment the agents noted. A UTR belongs to one payment only, so a second use is a mistake or a trick.
   */
  async utrUsedOn(producerId: string, utr: string): Promise<{ orderCode: string | null; advance: boolean } | null> {
    const order = await this.db.order.findFirst({ where: { producerId, advanceRef: utr }, select: { code: true } });
    if (order) return { orderCode: order.code, advance: true };
    const step = await this.db.agentStep.findFirst({
      where: { producerId, action: "payment claimed", detail: { startsWith: `UTR ${utr} ` } }, include: { thread: { select: { orderCode: true } } },
    });
    return step ? { orderCode: step.thread.orderCode, advance: false } : null;
  }

  /** The order's final sale document (tax invoice or bill of supply), not the proforma. */
  saleInvoice(orderCode: string) {
    return this.db.invoice.findFirst({
      where: { order: { code: orderCode }, kind: { not: "PROFORMA" } }, orderBy: { issuedAt: "desc" }, select: { number: true, total: true },
    }).then((i) => (i ? { number: i.number, total: Number(i.total) } : null));
  }
}

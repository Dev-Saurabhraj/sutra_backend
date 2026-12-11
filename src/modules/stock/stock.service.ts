import { AppError } from "../../core/errors.js";
import type { Repositories, UnitOfWork } from "../../data/unit-of-work.js";
import { purchasePlan, supplierOrderMessage } from "../../engine/purchase-plan.js";
import { materialHealth, USAGE_WINDOW_DAYS, type MaterialHealth } from "../../engine/reorder.js";
import { round2 } from "../../shared/money.js";
import { addDays, shortDate, type Clock } from "../../shared/time.js";
import type { ProducerRepository } from "../producers/producer.repository.js";

export type ReorderMessage = { message: string; whatsappUrl: string; supplier: string; eta: string; qty: number; unit: string };

export type PlanOrderLine = { materialId: string; qty: number };

export class StockService {
  constructor(
    private readonly repos: Repositories,
    private readonly producers: ProducerRepository,
    private readonly clock: Clock,
    private readonly uow?: UnitOfWork,
  ) {}

  /** Raw materials with run-out prediction, most urgent first. */
  async health(producerId: string): Promise<MaterialHealth[]> {
    const now = this.clock.now();
    const usage = await this.repos.stock.materialsWithUsage(producerId, addDays(now, -USAGE_WINDOW_DAYS));
    const rank = { CRITICAL: 0, LOW: 1, OK: 2 } as const;
    return usage
      .map((m) => materialHealth(m, now))
      .sort((a, b) => rank[a.status] - rank[b.status] || (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));
  }

  products(producerId: string) {
    return this.repos.stock.products(producerId);
  }

  /** Draft a WhatsApp reorder to the material's supplier and record it as sent. */
  async reorder(producerId: string, materialId: string, qty: number): Promise<ReorderMessage> {
    const [material, producer] = await Promise.all([
      this.repos.stock.materialWithSupplier(producerId, materialId),
      this.producers.findProfile(producerId),
    ]);
    if (!material || !producer) throw AppError.notFound("Material");
    const supplier = material.supplier;
    if (!supplier) throw AppError.badRequest("NO_SUPPLIER", "Add a supplier for this material first");

    const message =
      `Namaste ${supplier.name} ji, ${producer.businessName} (${producer.city}) se order: ${qty} ${material.unit} ${material.name}. ` +
      `Kripya ${supplier.leadTimeDays} din mein bhejein. Dhanyavaad. (Sutra se bheja gaya)`;
    await this.repos.stock.createSupplierOrder({ producerId, supplierId: supplier.id, materialId, qty, message });
    await this.repos.alerts.markRead(producerId, undefined, "LOW_STOCK");

    const phone = supplier.phone.replace(/\D/g, "");
    return {
      message,
      whatsappUrl: `https://wa.me/${phone}?text=${encodeURIComponent(message)}`,
      supplier: supplier.name,
      eta: shortDate(addDays(this.clock.now(), supplier.leadTimeDays)),
      qty,
      unit: material.unit,
    };
  }

  /** A2: every low material, grouped by supplier, with suggested quantities, ready for the owner to check. */
  async purchasePlan(producerId: string) {
    const plan = purchasePlan(await this.health(producerId));
    const now = this.clock.now();
    return {
      ...plan,
      suppliers: plan.suppliers.map((s) => ({ ...s, eta: shortDate(addDays(now, s.supplier.leadTimeDays)), etaHi: shortDate(addDays(now, s.supplier.leadTimeDays), "hi") })),
    };
  }

  /**
   * The owner approved (and maybe changed) one supplier's lines: record each as a supplier order in one transaction
   * and hand back the WhatsApp message. Sutra never sends it by itself (RULES B2, C3): the owner taps send.
   */
  async sendPurchaseOrder(producerId: string, supplierId: string, lines: PlanOrderLine[]) {
    if (!this.uow) throw new Error("StockService needs a unit of work for purchase orders");
    const producer = await this.producers.findProfile(producerId);
    if (!producer) throw AppError.notFound("Producer");
    const unique = new Map(lines.filter((l) => l.qty > 0).map((l) => [l.materialId, l.qty]));
    if (unique.size === 0) throw AppError.badRequest("EMPTY_ORDER", "Choose at least one material");

    const materials = await Promise.all([...unique.keys()].map((id) => this.repos.stock.materialWithSupplier(producerId, id)));
    const supplier = materials[0]?.supplier;
    if (materials.some((m) => !m) || !supplier) throw AppError.notFound("Material");
    if (supplier.id !== supplierId || materials.some((m) => m!.supplier?.id !== supplierId)) {
      throw AppError.badRequest("WRONG_SUPPLIER", "These materials do not all come from this supplier");
    }
    const ordered = materials.map((m) => ({ id: m!.id, name: m!.name, unit: m!.unit, qty: unique.get(m!.id)! }));
    const message = supplierOrderMessage({ supplierName: supplier.name, business: producer.businessName, city: producer.city, leadTimeDays: supplier.leadTimeDays, lines: ordered });
    await this.uow.run(async (repos) => {
      for (const m of ordered) await repos.stock.createSupplierOrder({ producerId, supplierId, materialId: m.id, qty: m.qty, message });
      await repos.alerts.markRead(producerId, undefined, "LOW_STOCK");
    });
    return {
      message,
      whatsappUrl: `https://wa.me/${supplier.phone.replace(/\D/g, "")}?text=${encodeURIComponent(message)}`,
      supplier: supplier.name,
      eta: shortDate(addDays(this.clock.now(), supplier.leadTimeDays)),
      lines: ordered.map((m) => ({ materialId: m.id, qty: round2(m.qty), unit: m.unit })),
    };
  }
}

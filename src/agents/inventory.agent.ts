import { round3 } from "../shared/money.js";
import { shortDate } from "../shared/time.js";
import { Agent, type MaterialLine, type OrderStateT, type OrderUpdate } from "./order-state.js";

/** Inventory: what this order needs that the store doesn't have, and the purchase orders to the suppliers. */
export class InventoryAgent extends Agent {
  protected readonly agent = "INVENTORY" as const;

  check = async (s: OrderStateT): Promise<OrderUpdate> => {
    const [producer, o] = await Promise.all([this.producer(s), this.order(s)]);
    const q = await this.d.quotes.forProduct(producer, o.product.id, o.qty, o.wantedBy, o.id);
    const materials: MaterialLine[] = (q?.shortfalls ?? []).map((f) => ({
      materialId: f.materialId, name: f.name, nameHi: f.nameHi, unit: f.unit, needQty: round3(f.needQty),
      supplierName: f.supplierName, orderBy: f.orderBy.toISOString(),
    }));
    await this.log(
      s, "checked materials",
      materials.length
        ? materials.map((m) => `${m.name} short ${m.needQty} ${m.unit} (${m.supplierName}, order by ${shortDate(new Date(m.orderBy))})`).join(" · ")
        : `recipe for ${o.qty} × ${o.product.name}: everything in store`,
    );
    return { materials };
  };

  /** Owner said yes to the plan, which included buying these: one purchase order per supplier, sent on WhatsApp. */
  orderMaterials = async (s: OrderStateT): Promise<OrderUpdate> => {
    if (!s.materials.length) return {};
    const bySupplier = new Map<string, { supplierId: string; phone: string; lines: { materialId: string; qty: number }[] }>();
    for (const m of s.materials) {
      const mat = await this.d.repos.stock.materialWithSupplier(s.producerId, m.materialId);
      if (!mat?.supplier) continue;
      const group = bySupplier.get(mat.supplier.id) ?? { supplierId: mat.supplier.id, phone: mat.supplier.phone, lines: [] };
      group.lines.push({ materialId: m.materialId, qty: Math.ceil(m.needQty) });
      bySupplier.set(mat.supplier.id, group);
    }
    for (const g of bySupplier.values()) {
      const po = await this.d.stock.sendPurchaseOrder(s.producerId, g.supplierId, g.lines);
      await this.d.whatsapp.send(g.phone, po.message);
      await this.log(s, "purchase order sent", `${po.supplier}: ${po.lines.map((l) => `${l.qty} ${l.unit}`).join(", ")} · arrives ~${po.eta} (WhatsApp)`);
    }
    return {};
  };
}

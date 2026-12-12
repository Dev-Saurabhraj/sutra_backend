// Price floor: what one piece really costs (materials by recipe at the latest rates, plus piece wages),
// and what an order's rate leaves as margin. Small producers often quote below cost without knowing it.
import { round2 } from "../shared/money.js";

export type CostLine = { qtyPerUnit: number; costPerUnit: number };

/** Below this margin a quote is "thin": allowed, but flagged. */
export const THIN_MARGIN = 0.1;

export function unitCost(recipe: CostLine[], labourPerUnit: number) {
  const materials = round2(recipe.reduce((a, r) => a + r.qtyPerUnit * r.costPerUnit, 0));
  const labour = round2(labourPerUnit);
  return { materials, labour, total: round2(materials + labour) };
}

export function margin(rate: number, cost: number) {
  const perUnit = round2(rate - cost);
  const share = rate > 0 ? perUnit / rate : 0;
  return {
    perUnit,
    pct: Math.round(share * 1000) / 10,
    belowCost: perUnit < 0,
    thin: perUnit >= 0 && share < THIN_MARGIN,
  };
}

export type PriceCheck = { rate: number; cost: { materials: number; labour: number; total: number; partners?: number }; margin: ReturnType<typeof margin>; labourKnown: boolean; partnerQty?: number };

/**
 * AG2: a deal shared with cluster weavers. Per piece of the whole order: own materials and wages for the pieces
 * woven here, plus what the partners are paid for theirs. Same sum as the deal desk's blended cost.
 */
export function dealPriceCheck(own: PriceCheck, qty: number, partners: { qty: number; rate: number }[]): PriceCheck {
  const partnerQty = Math.min(qty, partners.reduce((a, p) => a + p.qty, 0));
  if (qty <= 0 || partnerQty <= 0) return own;
  const ownShare = (qty - partnerQty) / qty;
  const materials = round2(own.cost.materials * ownShare);
  const labour = round2(own.cost.labour * ownShare);
  const paid = round2(partners.reduce((a, p) => a + p.qty * p.rate, 0) / qty);
  const total = round2(materials + labour + paid);
  return { ...own, cost: { materials, labour, partners: paid, total }, margin: margin(own.rate, total), partnerQty };
}

/** AG2: the main order of a deal carries DEAL-<its own code>; the partners' orders carry the same parent. */
export const isDealMain = (o: { code: string; parentCode?: string | null }) => o.parentCode === `DEAL-${o.code}`;

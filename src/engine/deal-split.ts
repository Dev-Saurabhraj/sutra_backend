// AG2: the deal the agents agreed, kept on the order so the owner sees its split and real margin BEFORE Accept
// (the partners' work orders only exist after Accept). Pure: no database.

export type DealPlanSource = { who: "OWN" | "PARTNER"; maker: string; qty: number; rate: number };

/** What sales.agent writes on agreement, from the chosen option. rate: OWN = our cost per piece, PARTNER = what we pay. */
export type DealPlan = { key: string; onTime: number; deliverBy: string; floor: number; unitCost: number; sources: DealPlanSource[] };

export type PartnerOrder = { maker: string; qty: number; rate: number };

export type DealSplit = {
  own: number;
  cluster: number;
  makers: number;
  from: "plan" | "orders";
  partners: { maker: string; qty: number }[];
};

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The stored JSON back as a DealPlan, or null if it is missing or not one (old rows, hand edits). */
export function parseDealPlan(json: unknown): DealPlan | null {
  if (!json || typeof json !== "object") return null;
  const p = json as Record<string, unknown>;
  if (typeof p.key !== "string" || !isNum(p.onTime) || typeof p.deliverBy !== "string" || !isNum(p.floor) || !isNum(p.unitCost) || !Array.isArray(p.sources)) return null;
  const sources: DealPlanSource[] = [];
  for (const s of p.sources as Record<string, unknown>[]) {
    if (!s || (s.who !== "OWN" && s.who !== "PARTNER") || typeof s.maker !== "string" || !isNum(s.qty) || !isNum(s.rate)) return null;
    sources.push({ who: s.who, maker: s.maker, qty: s.qty, rate: s.rate });
  }
  return { key: p.key, onTime: p.onTime, deliverBy: p.deliverBy, floor: p.floor, unitCost: p.unitCost, sources };
}

/** Who the cluster share is with: the partners' work orders once they exist, else the agreed plan's partner sources. */
export function dealPartners(orders: PartnerOrder[], plan: DealPlan | null): { from: "plan" | "orders"; partners: PartnerOrder[] } {
  if (orders.length) return { from: "orders", partners: orders };
  const planned = (plan?.sources ?? []).filter((s) => s.who === "PARTNER" && s.qty > 0).map((s) => ({ maker: s.maker, qty: s.qty, rate: s.rate }));
  return { from: "plan", partners: planned };
}

/**
 * Own looms vs cluster for an order of `qty` pieces. null when it is not a deal (no plan and no partner orders).
 * own + cluster === qty always (cluster capped at qty); partners largest first.
 */
export function dealSplit(qty: number, orders: PartnerOrder[], plan: DealPlan | null): DealSplit | null {
  if (!plan && !orders.length) return null;
  const { from, partners } = dealPartners(orders, plan);
  const cluster = Math.min(qty, partners.reduce((a, p) => a + p.qty, 0));
  return {
    own: qty - cluster,
    cluster,
    makers: partners.length,
    from,
    partners: partners.map((p) => ({ maker: p.maker, qty: p.qty })).sort((a, b) => b.qty - a.qty),
  };
}

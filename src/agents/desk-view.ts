/**
 * AG3: what the owner's home page shows of the agents at work. Pure: the service hands in rows and `now`.
 * Read-only and owner-only. Step details (floor, margin, buyer's words) stay in the journal; the app shows the step's
 * name in the owner's language, and whether a model or the rules decided it.
 */

export const DESK_AGENTS = ["ORCHESTRATOR", "SALES", "PRODUCTION", "INVENTORY", "FINANCE"] as const;
export type DeskAgent = (typeof DESK_AGENTS)[number];

/** An agent counts as busy for this long after its last step: a few of the app's 3-second looks. */
export const BUSY_MS = 12_000;
/** How many of the order's latest steps the card lists. */
export const DESK_STEPS = 6;

export type DeskThread = { orderCode: string; status: string; waitingFor: string | null; updatedAt: Date };
export type DeskStep = { id: string; agent: string; action: string; brain: string | null; at: Date };
export type DeskOrder = { code: string; buyer: string | null; qty: number; product: string; productHi: string; status: string };

/**
 * The order's journey as the card draws it: read → bargain → owner's OK → advance → making → paid.
 * `at` is the stop the agents are on (0–5); 6 means the journey is over.
 */
export const JOURNEY_STOPS = 6;
const STOP: Record<string, number> = {
  INTAKE: 0, NEGOTIATION: 1, OWNER_DECISION: 2, ADVANCE: 3, PRODUCTION: 4, DISPATCH: 5, PAYMENT: 5, CLOSED: JOURNEY_STOPS,
};

export type DeskEnd = "CLOSED" | "NO_DEAL" | "FAILED";

export type DeskView = {
  /** Orders the agents are still looking after. */
  live: number;
  /** Orders waiting for the owner's Accept or Decline. */
  needsYou: number;
  agents: { agent: DeskAgent; busy: boolean; lastAction: string | null; at: string | null }[];
  focus: null | {
    order: string; buyer: string | null; qty: number; product: string; productHi: string;
    status: string; stage: string | null; at: number; ended: DeskEnd | null; needsYou: boolean;
    steps: { id: string; agent: string; action: string; ai: boolean; at: string }[];
  };
};

const isLive = (t: DeskThread) => t.status === "RUNNING" || t.status === "WAITING";

/** The order the card follows: the live one touched last, else the last one the agents finished. */
export function focusThread(threads: DeskThread[]): DeskThread | null {
  const newest = [...threads].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  return newest.find(isLive) ?? newest[0] ?? null;
}

/** Where the order is on its journey. A finished thread is at the end, however it ended. */
export function journeyStop(t: Pick<DeskThread, "status" | "waitingFor">): number {
  if (t.status === "DONE" || t.status === "FAILED") return JOURNEY_STOPS;
  return STOP[t.waitingFor ?? "INTAKE"] ?? 0;
}

/** How a finished order ended, from the thread and the order's own status. */
export function journeyEnd(t: Pick<DeskThread, "status">, orderStatus: string): DeskEnd | null {
  if (t.status === "FAILED") return "FAILED";
  if (t.status !== "DONE") return null;
  return orderStatus === "QUOTED" || orderStatus === "DECLINED" ? "NO_DEAL" : "CLOSED";
}

export function deskView(input: {
  threads: DeskThread[];
  lastByAgent: Partial<Record<string, { action: string; at: Date }>>;
  focusOrder: DeskOrder | null;
  focusSteps: DeskStep[];
  now: Date;
}): DeskView {
  const { threads, lastByAgent, focusOrder, focusSteps, now } = input;
  const live = threads.filter(isLive);
  const t = focusOrder ? threads.find((x) => x.orderCode === focusOrder.code) ?? null : null;
  const waitsForOwner = (x: DeskThread) => x.status === "WAITING" && x.waitingFor === "OWNER_DECISION";
  return {
    live: live.length,
    needsYou: threads.filter(waitsForOwner).length,
    agents: DESK_AGENTS.map((agent) => {
      const last = lastByAgent[agent];
      return {
        agent,
        busy: !!last && now.getTime() - last.at.getTime() < BUSY_MS,
        lastAction: last?.action ?? null,
        at: last?.at.toISOString() ?? null,
      };
    }),
    focus: t && focusOrder
      ? {
        order: focusOrder.code, buyer: focusOrder.buyer, qty: focusOrder.qty, product: focusOrder.product, productHi: focusOrder.productHi,
        status: t.status, stage: t.waitingFor, at: journeyStop(t), ended: journeyEnd(t, focusOrder.status), needsYou: waitsForOwner(t),
        steps: focusSteps
          // "noted" is an event the order had no use for: nothing happened, so nothing to show
          .filter((s) => s.action !== "noted")
          .slice(-DESK_STEPS)
          .map((s) => ({ id: s.id, agent: s.agent, action: s.action, ai: !!s.brain?.startsWith("ai:"), at: s.at.toISOString() })),
      }
      : null,
  };
}

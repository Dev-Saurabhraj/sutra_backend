// What the agents' periodic sweep does besides crash recovery: nudge a buyer about an unpaid advance, and catch up
// with an owner's action whose event never reached the graph. Pure functions over plain data (RULES A1.2).
import type { AgentEvent } from "./order-state.js";

export const DAY_MS = 86_400_000;

/** The journal action that marks an order as reminded: at most one reminder per order, whichever instance sends it. */
export const REMINDED = "reminded advance";

/**
 * One polite reminder per order: the advance was asked (REQUESTED, not yet claimed or paid) at least `remindMs` ago
 * and no reminder went out before.
 */
export function advanceReminderDue(
  order: { advanceStatus: string | null; advanceRequestedAt: Date | null },
  alreadyReminded: boolean,
  now: Date,
  remindMs: number,
): boolean {
  if (alreadyReminded || order.advanceStatus !== "REQUESTED" || !order.advanceRequestedAt) return false;
  return now.getTime() - order.advanceRequestedAt.getTime() >= remindMs;
}

/**
 * The owner already acted in the app, but the graph still waits as if not (the event was lost to a crash or a
 * restart): the event to resume it with, or null. `graceMs` leaves a just-made change to the live event.
 */
export function missedOwnerEvent(
  waitingFor: string | null,
  order: { status: string; updatedAt: Date; advanceStatus: string | null; advancePaidAt: Date | null },
  now: Date,
  graceMs: number,
): AgentEvent | null {
  const settled = (at: Date | null) => !!at && now.getTime() - at.getTime() >= graceMs;
  if (waitingFor === "OWNER_DECISION" && settled(order.updatedAt)) {
    if (order.status === "DECLINED") return { type: "owner_decided", accepted: false };
    if (order.status === "CONFIRMED" || order.status === "IN_PRODUCTION") return { type: "owner_decided", accepted: true };
  }
  if (waitingFor === "ADVANCE" && order.advanceStatus === "PAID" && settled(order.advancePaidAt)) return { type: "advance_confirmed" };
  return null;
}

/** Stored buyer messages are kept this long after they were handled (DPDP: no longer than needed). */
export const INBOUND_KEEP_DAYS = 90;

export function inboundPurgeBefore(now: Date): Date {
  return new Date(now.getTime() - INBOUND_KEEP_DAYS * DAY_MS);
}

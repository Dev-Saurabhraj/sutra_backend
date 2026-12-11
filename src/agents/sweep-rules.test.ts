import { describe, expect, it } from "vitest";
import { advanceReminderDue, DAY_MS, inboundPurgeBefore, missedOwnerEvent } from "./sweep-rules.js";

const now = new Date("2026-12-12T10:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("advanceReminderDue", () => {
  const asked = (ms: number) => ({ advanceStatus: "REQUESTED", advanceRequestedAt: ago(ms) });
  it("is due two days after the advance was asked", () => expect(advanceReminderDue(asked(2 * DAY_MS), false, now, 2 * DAY_MS)).toBe(true));
  it("is not due before that", () => expect(advanceReminderDue(asked(2 * DAY_MS - 1), false, now, 2 * DAY_MS)).toBe(false));
  it("goes out once per order", () => expect(advanceReminderDue(asked(5 * DAY_MS), true, now, 2 * DAY_MS)).toBe(false));
  it("is not sent once the buyer claimed or the owner confirmed the money", () => {
    expect(advanceReminderDue({ advanceStatus: "CLAIMED", advanceRequestedAt: ago(5 * DAY_MS) }, false, now, 2 * DAY_MS)).toBe(false);
    expect(advanceReminderDue({ advanceStatus: "PAID", advanceRequestedAt: ago(5 * DAY_MS) }, false, now, 2 * DAY_MS)).toBe(false);
  });
  it("needs an advance that was asked at all", () => {
    expect(advanceReminderDue({ advanceStatus: null, advanceRequestedAt: null }, false, now, 2 * DAY_MS)).toBe(false);
  });
});

describe("missedOwnerEvent", () => {
  const order = (o: Partial<{ status: string; updatedAt: Date; advanceStatus: string | null; advancePaidAt: Date | null }>) =>
    ({ status: "QUOTED", updatedAt: ago(120_000), advanceStatus: null, advancePaidAt: null, ...o });
  const grace = 60_000;

  it("catches up with an Accept the graph never heard of", () => {
    expect(missedOwnerEvent("OWNER_DECISION", order({ status: "CONFIRMED" }), now, grace)).toEqual({ type: "owner_decided", accepted: true });
    expect(missedOwnerEvent("OWNER_DECISION", order({ status: "IN_PRODUCTION" }), now, grace)).toEqual({ type: "owner_decided", accepted: true });
  });
  it("catches up with a Decline", () => {
    expect(missedOwnerEvent("OWNER_DECISION", order({ status: "DECLINED" }), now, grace)).toEqual({ type: "owner_decided", accepted: false });
  });
  it("leaves an order the owner has not answered", () => expect(missedOwnerEvent("OWNER_DECISION", order({}), now, grace)).toBeNull());
  it("leaves a change just made to its own live event", () => {
    expect(missedOwnerEvent("OWNER_DECISION", order({ status: "CONFIRMED", updatedAt: ago(5_000) }), now, grace)).toBeNull();
  });
  it("catches up with an advance the owner confirmed", () => {
    expect(missedOwnerEvent("ADVANCE", order({ status: "CONFIRMED", advanceStatus: "PAID", advancePaidAt: ago(120_000) }), now, grace)).toEqual({ type: "advance_confirmed" });
  });
  it("does not treat a buyer's claim as money received", () => {
    expect(missedOwnerEvent("ADVANCE", order({ status: "CONFIRMED", advanceStatus: "CLAIMED" }), now, grace)).toBeNull();
  });
  it("only acts at the stage the event belongs to", () => {
    expect(missedOwnerEvent("PRODUCTION", order({ status: "CONFIRMED", advanceStatus: "PAID", advancePaidAt: ago(120_000) }), now, grace)).toBeNull();
    expect(missedOwnerEvent("NEGOTIATION", order({ status: "CONFIRMED" }), now, grace)).toBeNull();
  });
});

describe("inboundPurgeBefore", () => {
  it("keeps handled buyer messages 90 days", () => expect(inboundPurgeBefore(now).toISOString()).toBe("2026-09-13T10:00:00.000Z"));
});

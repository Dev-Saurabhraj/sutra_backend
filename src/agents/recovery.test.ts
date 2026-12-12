import { describe, expect, it } from "vitest";
import { isAbandoned, planInbound, planThread, resumeSafely, type GraphPoint } from "./recovery.js";

const point = (p: Partial<GraphPoint>): GraphPoint => ({ checkpointId: "cp-2", interrupted: false, next: 0, ...p });
const now = new Date("2026-12-12T10:00:00Z");

describe("planInbound: a queued WhatsApp after a crash", () => {
  it("replays a message that never reached a thread", () => {
    expect(planInbound({ threadId: null, appliedOn: null }, { exists: false, point: null })).toEqual({ kind: "replay" });
  });

  it("replays when the thread it was meant for was never created", () => {
    expect(planInbound({ threadId: "t1", appliedOn: null }, { exists: false, point: null })).toEqual({ kind: "replay" });
  });

  it("starts the same thread again when nothing was checkpointed: no second order", () => {
    expect(planInbound({ threadId: "t1", appliedOn: null }, { exists: true, point: point({ checkpointId: null }) }))
      .toEqual({ kind: "restart_thread", threadId: "t1" });
  });

  it("hands the message to the thread again when its graph did not move", () => {
    expect(planInbound({ threadId: "t1", appliedOn: "cp-2" }, { exists: true, point: point({ checkpointId: "cp-2", interrupted: true }) }))
      .toEqual({ kind: "resume_again", threadId: "t1" });
  });

  it("only finishes the thread when the graph moved past the message (never applies it twice)", () => {
    expect(planInbound({ threadId: "t1", appliedOn: "cp-2" }, { exists: true, point: point({ checkpointId: "cp-5", next: 1 }) }))
      .toEqual({ kind: "finish_thread", threadId: "t1" });
  });

  it("treats a new order whose graph got going as spent too", () => {
    expect(planInbound({ threadId: "t1", appliedOn: null }, { exists: true, point: point({ checkpointId: "cp-1", next: 2 }) }))
      .toEqual({ kind: "finish_thread", threadId: "t1" });
  });
});

describe("planThread: a thread left RUNNING", () => {
  it("fails it when nothing was ever saved", () => expect(planThread(point({ checkpointId: null }))).toEqual({ kind: "fail" }));
  it("marks it waiting when it is parked at an interrupt", () => expect(planThread(point({ interrupted: true, next: 1 }))).toEqual({ kind: "mark_waiting" }));
  it("carries on when it was cut between steps", () => expect(planThread(point({ next: 2 }))).toEqual({ kind: "continue" }));
  it("marks it done when the graph had finished", () => expect(planThread(point({ next: 0 }))).toEqual({ kind: "mark_done" }));
});

describe("resumeSafely", () => {
  it("resumes only at an interrupt", () => expect(resumeSafely(point({ interrupted: true, next: 1 }))).toBe("resume"));
  it("finishes a cut run before giving it the event", () => expect(resumeSafely(point({ next: 1 }))).toBe("continue_first"));
  it("has nothing to resume on a finished graph", () => expect(resumeSafely(point({ next: 0 }))).toBe("nothing_to_resume"));
});

describe("isAbandoned", () => {
  const at = (ms: number) => new Date(now.getTime() + ms);
  it("keeps a thread whose lease is still live (another instance is working on it)", () => {
    expect(isAbandoned({ updatedAt: at(-600_000) }, { leaseUntil: at(1000) }, 60_000, now)).toBe(false);
  });
  it("takes a thread over once its lease ran out", () => expect(isAbandoned({ updatedAt: at(-1000) }, { leaseUntil: at(-1) }, 60_000, now)).toBe(true));
  it("waits a whole lease time before taking a thread nobody leased", () => {
    expect(isAbandoned({ updatedAt: at(-59_000) }, null, 60_000, now)).toBe(false);
    expect(isAbandoned({ updatedAt: at(-60_000) }, null, 60_000, now)).toBe(true);
  });
});

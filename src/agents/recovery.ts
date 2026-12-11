// What to do with agent work a crash or restart cut off. Pure functions over plain data (RULES A1.2): the runner
// reads the rows and the graph's checkpoint, these decide, the runner acts.

/** A thread's graph as the checkpointer last saved it. */
export type GraphPoint = {
  /** null: nothing was ever saved for this thread (cut before the graph's first step). */
  checkpointId: string | null;
  /** The graph is parked at an interrupt, waiting for an event. */
  interrupted: boolean;
  /** Nodes still to run (empty: the graph reached its end, or nothing was saved). */
  next: number;
};

export type InboundPlan =
  /** never reached a graph (or its thread was never created): handle it as if it just arrived */
  | { kind: "replay" }
  /** its thread exists but has no checkpoint: start that same thread again with this message */
  | { kind: "restart_thread"; threadId: string }
  /** the thread did not move since the message was handed to it: give it the message again */
  | { kind: "resume_again"; threadId: string }
  /** the graph moved past the message: only finish what was cut, the message is spent */
  | { kind: "finish_thread"; threadId: string };

/**
 * A stored WhatsApp that is still QUEUED after its lease ran out. `appliedOn` is the checkpoint it was handed to
 * the graph on (null for a new order), `now` the thread's checkpoint today.
 */
export function planInbound(msg: { threadId: string | null; appliedOn: string | null }, thread: { exists: boolean; point: GraphPoint | null }): InboundPlan {
  if (!msg.threadId || !thread.exists) return { kind: "replay" };
  const now = thread.point?.checkpointId ?? null;
  if (now === null) return { kind: "restart_thread", threadId: msg.threadId };
  if (now === msg.appliedOn) return { kind: "resume_again", threadId: msg.threadId };
  return { kind: "finish_thread", threadId: msg.threadId };
}

export type ThreadPlan =
  /** nothing saved, nothing to replay: tell the owner the order stopped */
  | { kind: "fail" }
  /** parked at an interrupt already: the status row was just not written before the cut */
  | { kind: "mark_waiting" }
  /** cut between two steps: carry on from the last checkpoint */
  | { kind: "continue" }
  /** the graph had finished: only the status row was not written */
  | { kind: "mark_done" };

/** A thread left RUNNING by a crash, with no queued message to replay for it. */
export function planThread(point: GraphPoint): ThreadPlan {
  if (point.checkpointId === null) return { kind: "fail" };
  if (point.interrupted) return { kind: "mark_waiting" };
  return point.next > 0 ? { kind: "continue" } : { kind: "mark_done" };
}

/** Resuming with an event is only safe when the graph waits at an interrupt; else first finish what was cut. */
export function resumeSafely(point: GraphPoint): "resume" | "continue_first" | "nothing_to_resume" {
  if (point.interrupted) return "resume";
  return point.next > 0 ? "continue_first" : "nothing_to_resume";
}

/**
 * A RUNNING thread is abandoned (cut off by a crash or a restart) when its lease ran out. One with no lease row at all
 * was started before leases existed, or by an instance that died before taking one: abandoned once it has been
 * quiet for a whole lease time.
 */
export function isAbandoned(thread: { updatedAt: Date }, lease: { leaseUntil: Date } | null, leaseMs: number, now: Date): boolean {
  if (lease) return lease.leaseUntil.getTime() <= now.getTime();
  return now.getTime() - thread.updatedAt.getTime() >= leaseMs;
}

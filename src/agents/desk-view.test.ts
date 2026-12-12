import { describe, expect, it } from "vitest";
import { AgentDeskService, type DeskSource } from "./agent-desk.service.js";
import { BUSY_MS, DESK_STEPS, JOURNEY_STOPS, deskView, focusThread, journeyEnd, journeyStop, type DeskStep, type DeskThread } from "./desk-view.js";

const now = new Date("2026-12-12T10:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const thread = (orderCode: string, o: Partial<DeskThread> = {}): DeskThread => ({ orderCode, status: "WAITING", waitingFor: "INTAKE", updatedAt: ago(60_000), ...o });
const step = (n: number, o: Partial<DeskStep> = {}): DeskStep => ({ id: `s${n}`, agent: "SALES", action: "read WhatsApp", brain: "rules", at: ago(1000 * (100 - n)), ...o });
const order = (code: string, status = "QUOTED") => ({ code, buyer: "Kaveri Boutique", qty: 400, product: "Cotton saree", productHi: "सूती साड़ी", status });

describe("focusThread", () => {
  it("follows the live order touched last", () => {
    const t = focusThread([thread("A", { updatedAt: ago(5000) }), thread("B", { updatedAt: ago(1000) }), thread("C", { status: "DONE", updatedAt: ago(10) })]);
    expect(t?.orderCode).toBe("B");
  });
  it("falls back to the last finished order, so the card is not empty after a demo", () => {
    expect(focusThread([thread("A", { status: "DONE", updatedAt: ago(5000) }), thread("B", { status: "FAILED", updatedAt: ago(100) })])?.orderCode).toBe("B");
  });
  it("is null with no agent orders", () => expect(focusThread([])).toBeNull());
});

describe("journeyStop / journeyEnd", () => {
  it("maps what the graph waits for to a stop on the thread", () => {
    expect(journeyStop({ status: "RUNNING", waitingFor: null })).toBe(0);
    expect(journeyStop({ status: "WAITING", waitingFor: "NEGOTIATION" })).toBe(1);
    expect(journeyStop({ status: "WAITING", waitingFor: "OWNER_DECISION" })).toBe(2);
    expect(journeyStop({ status: "WAITING", waitingFor: "ADVANCE" })).toBe(3);
    expect(journeyStop({ status: "WAITING", waitingFor: "PRODUCTION" })).toBe(4);
    expect(journeyStop({ status: "WAITING", waitingFor: "PAYMENT" })).toBe(5);
  });
  it("puts a finished order at the end however it ended", () => {
    expect(journeyStop({ status: "DONE", waitingFor: null })).toBe(JOURNEY_STOPS);
    expect(journeyStop({ status: "FAILED", waitingFor: "ADVANCE" })).toBe(JOURNEY_STOPS);
  });
  it("tells a closed deal from no deal and a failure", () => {
    expect(journeyEnd({ status: "DONE" }, "DELIVERED")).toBe("CLOSED");
    expect(journeyEnd({ status: "DONE" }, "DECLINED")).toBe("NO_DEAL");
    expect(journeyEnd({ status: "DONE" }, "QUOTED")).toBe("NO_DEAL");
    expect(journeyEnd({ status: "FAILED" }, "QUOTED")).toBe("FAILED");
    expect(journeyEnd({ status: "WAITING" }, "QUOTED")).toBeNull();
  });
});

describe("deskView", () => {
  const threads = [thread("SUT-1", { waitingFor: "OWNER_DECISION" }), thread("SUT-2", { status: "DONE", waitingFor: null })];

  it("lights only the agents that worked in the last few seconds", () => {
    const v = deskView({
      threads, focusOrder: null, focusSteps: [], now,
      lastByAgent: { SALES: { action: "offered deal", at: ago(BUSY_MS - 1) }, FINANCE: { action: "priced options", at: ago(BUSY_MS + 1) } },
    });
    expect(v.agents.map((a) => a.agent)).toEqual(["ORCHESTRATOR", "SALES", "PRODUCTION", "INVENTORY", "FINANCE"]);
    expect(v.agents.find((a) => a.agent === "SALES")).toMatchObject({ busy: true, lastAction: "offered deal" });
    expect(v.agents.find((a) => a.agent === "FINANCE")?.busy).toBe(false);
    expect(v.agents.find((a) => a.agent === "PRODUCTION")).toMatchObject({ busy: false, lastAction: null, at: null });
  });

  it("counts live orders and the ones waiting for the owner", () => {
    const v = deskView({ threads, focusOrder: null, focusSteps: [], lastByAgent: {}, now });
    expect(v.live).toBe(1);
    expect(v.needsYou).toBe(1);
    expect(v.focus).toBeNull();
  });

  it("follows the order with its stop, its latest steps and who decided each", () => {
    const steps = Array.from({ length: 9 }, (_, i) => step(i, i === 8 ? { brain: "ai:groq/llama", action: "read reply" } : {}));
    steps.splice(7, 0, step(99, { action: "noted" }));
    const v = deskView({ threads, focusOrder: order("SUT-1"), focusSteps: steps, lastByAgent: {}, now });
    expect(v.focus).toMatchObject({ order: "SUT-1", buyer: "Kaveri Boutique", qty: 400, at: 2, ended: null, needsYou: true, stage: "OWNER_DECISION" });
    expect(v.focus?.steps).toHaveLength(DESK_STEPS);
    expect(v.focus?.steps.some((s) => s.action === "noted")).toBe(false);
    expect(v.focus?.steps.at(-1)).toMatchObject({ action: "read reply", ai: true });
    expect(v.focus?.steps[0]?.ai).toBe(false);
  });

  it("never carries a step's detail (floor, margin, the buyer's words) to the app", () => {
    const v = deskView({ threads, focusOrder: order("SUT-1"), focusSteps: [step(1)], lastByAgent: {}, now });
    expect(Object.keys(v.focus?.steps[0] ?? {}).sort()).toEqual(["action", "agent", "ai", "at", "id"]);
  });
});

describe("AgentDeskService", () => {
  const source = (o: Partial<DeskSource> = {}): DeskSource => ({
    deskThreads: async () => [thread("SUT-7", { status: "RUNNING", waitingFor: null, updatedAt: ago(1000) })],
    lastStepByAgent: async () => ({ PRODUCTION: { action: "asked cluster", at: ago(2000) } }),
    orderSteps: async () => [step(1), step(2, { agent: "PRODUCTION", action: "asked cluster" })],
    deskOrder: async (_p, code) => order(code),
    ...o,
  });
  const clock = { now: () => now };

  it("shows the live order and who is at work on it", async () => {
    const v = await new AgentDeskService(source(), clock).view("p1");
    expect(v.live).toBe(1);
    expect(v.focus).toMatchObject({ order: "SUT-7", at: 0, status: "RUNNING" });
    expect(v.focus?.steps.map((s) => s.action)).toEqual(["read WhatsApp", "asked cluster"]);
    expect(v.agents.find((a) => a.agent === "PRODUCTION")?.busy).toBe(true);
  });

  it("is an empty desk for a business the agents never worked for", async () => {
    const v = await new AgentDeskService(source({ deskThreads: async () => [], lastStepByAgent: async () => ({}) }), clock).view("p1");
    expect(v).toMatchObject({ live: 0, needsYou: 0, focus: null });
    expect(v.agents.every((a) => !a.busy)).toBe(true);
  });

  it("drops the focus when the order behind a thread is gone", async () => {
    const v = await new AgentDeskService(source({ deskOrder: async () => null }), clock).view("p1");
    expect(v.focus).toBeNull();
    expect(v.live).toBe(1);
  });
});

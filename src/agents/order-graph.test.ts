import { describe, expect, it } from "vitest";
import { Orchestrator } from "./order-graph.js";
import type { AgentDeps, AgentEvent, OrderStateT, Stage } from "./order-state.js";

const boss = new Orchestrator({} as AgentDeps);
const at = (stage: Stage, event: AgentEvent | null) => ({ stage, event }) as OrderStateT;

describe("orchestrator routing", () => {
  it("owner's yes starts sales, inventory, finance and the cluster share together; no ends with sales", () => {
    expect(boss.route(at("OWNER_DECISION", { type: "owner_decided", accepted: true }))).toEqual(["sales_confirm", "inventory_order", "finance_advance", "production_share"]);
    expect(boss.route(at("OWNER_DECISION", { type: "owner_decided", accepted: false }))).toBe("sales_decline");
  });

  it("a late or repeated decision is ignored, never re-run", () => {
    expect(boss.route(at("PRODUCTION", { type: "owner_decided", accepted: true }))).toBe("ignore");
  });

  it("production news only counts while the order is being made", () => {
    expect(boss.route(at("PRODUCTION", { type: "produced" }))).toBe("production_progress");
    expect(boss.route(at("ADVANCE", { type: "produced" }))).toBe("production_progress");
    expect(boss.route(at("PAYMENT", { type: "produced" }))).toBe("ignore");
  });

  it("the advance starts production only when one was asked", () => {
    expect(boss.route(at("ADVANCE", { type: "advance_confirmed" }))).toBe("production_start");
    expect(boss.route(at("PRODUCTION", { type: "advance_confirmed" }))).toBe("ignore");
  });

  it("payment closes the books only after dispatch", () => {
    expect(boss.route(at("PAYMENT", { type: "settled" }))).toBe("finance_close");
    expect(boss.route(at("PRODUCTION", { type: "settled" }))).toBe("ignore");
  });

  it("buyer messages go to finance (a UTR) or sales (anything else)", () => {
    expect(boss.route(at("ADVANCE", { type: "buyer_paid", utr: "412345678901", text: "paid" }))).toBe("finance_payment");
    expect(boss.route(at("PRODUCTION", { type: "buyer_message", text: "status?" }))).toBe("sales_answer");
    expect(boss.route(at("PRODUCTION", null))).toBe("ignore");
  });

  it("while haggling, the buyer's reply goes to the negotiation, and the owner can't accept yet", () => {
    expect(boss.route(at("NEGOTIATION", { type: "buyer_message", text: "can you do 2950?" }))).toBe("sales_negotiate");
    expect(boss.route(at("NEGOTIATION", { type: "owner_decided", accepted: true }))).toBe("ignore");
  });
});

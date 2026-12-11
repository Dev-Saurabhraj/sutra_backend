import { END, START, StateGraph, interrupt, type BaseCheckpointSaver } from "@langchain/langgraph";
import { inr } from "../shared/money.js";
import { shortDate } from "../shared/time.js";
import { FinanceAgent } from "./finance.agent.js";
import { InventoryAgent } from "./inventory.agent.js";
import { Agent, OrderState, type AgentDeps, type AgentEvent, type OrderStateT, type OrderUpdate } from "./order-state.js";
import { ProductionAgent } from "./production.agent.js";
import { SalesAgent } from "./sales.agent.js";

const hiDay = (iso: string | null | undefined) => (iso ? shortDate(new Date(iso), "hi") : "");
const enDay = (iso: string | null | undefined) => (iso ? shortDate(new Date(iso)) : "");

/**
 * Orchestrator: puts the specialists' findings in front of the owner as one decision, then waits for whatever
 * happens next (the owner in the app, the buyer on WhatsApp, the factory floor) and sends it to the right agent.
 */
export class Orchestrator extends Agent {
  protected readonly agent = "ORCHESTRATOR" as const;

  briefOwner = async (s: OrderStateT): Promise<OrderUpdate> => {
    const o = await this.order(s);
    const p = s.production;
    const f = s.finance;
    const buyer = o.buyer?.business ?? "Buyer";
    const when = !p || p.canMeet
      ? { hi: `पूरे ${o.qty} समय पर बन जाएँगे`, en: `all ${o.qty} on time` }
      : p.qtyByWanted > 0
        ? { hi: `${p.qtyByWanted} तारीख़ तक बनेंगे, पूरे ${o.qty} ${hiDay(p.fullDate)} तक`, en: `${p.qtyByWanted} by the date, all ${o.qty} by ${enDay(p.fullDate)}` }
        : { hi: `लूम दूसरे ऑर्डर में लगे हैं: पूरे ${o.qty} ${hiDay(p.fullDate)} तक`, en: `looms busy with other orders: all ${o.qty} by ${enDay(p.fullDate)}` };
    const buy = s.materials.length
      ? { hi: `ख़रीदना होगा: ${s.materials.map((m) => `${m.nameHi} ${m.needQty} ${m.unit}`).join(", ")}`, en: `to buy: ${s.materials.map((m) => `${m.name} ${m.needQty} ${m.unit}`).join(", ")}` }
      : { hi: "माल पूरा है", en: "materials in store" };
    const money = f ? { hi: `मुनाफ़ा ${f.marginPct}%${f.thin ? " (कम)" : ""}, एडवांस ${f.advancePct}%`, en: `margin ${f.marginPct}%${f.thin ? " (thin)" : ""}, ${f.advancePct}% advance` } : { hi: "", en: "" };
    const hi = `🤖 Sutra ने तैयार किया: ${buyer} को ${o.qty} ${o.product.nameHi} ${hiDay(o.wantedBy?.toISOString())} तक चाहिए। ${when.hi}। ${buy.hi}। ${money.hi}। मंज़ूर करें तो Sutra एडवांस माँगेगा और माल का ऑर्डर भेजेगा।`;
    const en = `Sutra prepared: ${buyer} wants ${o.qty} ${o.product.name} by ${enDay(o.wantedBy?.toISOString())}. ${when.en}; ${buy.en}; ${money.en}. Accept and Sutra asks the advance and orders the materials.`;
    await this.d.repos.orders.addMessage({ producerId: s.producerId, orderId: o.id, sender: "SUTRA", text: hi, textHi: hi, textEn: en });
    await this.d.repos.alerts.create({
      producerId: s.producerId, kind: "ORDER", route: `/order/${o.code}`,
      title: `Plan ready for ${o.code}: ${o.qty} ${o.product.name} for ${buyer}. Accept?`,
      titleHi: `${o.code} का प्लान तैयार: ${buyer}, ${o.qty} ${o.product.nameHi}। मंज़ूर करें?`,
      body: en.slice(0, 480), bodyHi: hi.slice(0, 480),
    });
    await this.log(s, "asked owner", `${when.en} · ${buy.en} · ${money.en} → waiting for Accept in the app`);
    return { stage: "OWNER_DECISION" };
  };

  /** The graph sleeps here (checkpointed in Postgres) until an event resumes it. */
  wait = async (s: OrderStateT): Promise<OrderUpdate> => {
    const event = interrupt<{ stage: string; orderCode: string | null }, AgentEvent>({ stage: s.stage, orderCode: s.orderCode });
    return { event };
  };

  route = (s: OrderStateT): Next | Next[] => {
    const e = s.event;
    if (!e) return "ignore";
    switch (e.type) {
      case "owner_decided":
        if (s.stage !== "OWNER_DECISION") return "ignore";
        return e.accepted ? ["sales_confirm", "inventory_order", "finance_advance"] : "sales_decline";
      case "advance_confirmed":
        return s.stage === "ADVANCE" ? "production_start" : "ignore";
      case "produced":
        return s.stage === "ADVANCE" || s.stage === "PRODUCTION" ? "production_progress" : "ignore";
      case "dispatched":
        return "finance_dispatch";
      case "delivered":
        return "sales_delivered";
      case "settled":
        return s.stage === "PAYMENT" ? "finance_close" : "ignore";
      case "buyer_paid":
        return "finance_payment";
      case "buyer_message":
        return "sales_answer";
    }
  };

  ignore = async (s: OrderStateT): Promise<OrderUpdate> => {
    await this.log(s, "noted", `${s.event?.type ?? "nothing"} while ${s.stage.toLowerCase().replace("_", " ")}: no action`);
    return {};
  };

  close = async (s: OrderStateT): Promise<OrderUpdate> => {
    const f = s.finance;
    await this.log(s, "order closed", `${s.orderCode}: WhatsApp → plan → advance → production → dispatch → paid${f ? ` · ${inr(f.total)} at ${f.marginPct}% margin` : ""}`);
    return { done: true, stage: "CLOSED" };
  };
}

type Next =
  | "ignore" | "sales_confirm" | "inventory_order" | "finance_advance" | "sales_decline" | "production_start"
  | "production_progress" | "finance_dispatch" | "sales_delivered" | "finance_close" | "finance_payment" | "sales_answer";

/** One order, end to end. Specialists run in parallel where they don't depend on each other. */
export function buildOrderGraph(d: AgentDeps, checkpointer: BaseCheckpointSaver) {
  const sales = new SalesAgent(d);
  const production = new ProductionAgent(d);
  const inventory = new InventoryAgent(d);
  const finance = new FinanceAgent(d);
  const boss = new Orchestrator(d);

  return new StateGraph(OrderState)
    .addNode("sales_intake", sales.intake)
    .addNode("production_plan", production.plan)
    .addNode("inventory_check", inventory.check)
    .addNode("finance_check", finance.check)
    .addNode("brief_owner", boss.briefOwner)
    .addNode("wait", boss.wait)
    .addNode("ignore", boss.ignore)
    .addNode("sales_confirm", sales.confirm)
    .addNode("inventory_order", inventory.orderMaterials)
    .addNode("finance_advance", finance.askAdvance)
    .addNode("sales_decline", sales.decline)
    .addNode("production_start", production.started)
    .addNode("production_progress", production.progress)
    .addNode("finance_dispatch", finance.dispatched)
    .addNode("sales_delivered", sales.delivered)
    .addNode("finance_payment", finance.paymentClaimed)
    .addNode("sales_answer", sales.answer)
    .addNode("finance_close", finance.close)
    .addNode("orchestrator_close", boss.close)
    .addEdge(START, "sales_intake")
    .addConditionalEdges("sales_intake", (s) => (s.done ? END : ["production_plan", "inventory_check", "finance_check"]))
    .addEdge(["production_plan", "inventory_check", "finance_check"], "brief_owner")
    .addEdge("brief_owner", "wait")
    .addConditionalEdges("wait", boss.route)
    .addEdge(["sales_confirm", "inventory_order", "finance_advance"], "wait")
    .addEdge("sales_decline", END)
    .addEdge("finance_close", "orchestrator_close")
    .addEdge("orchestrator_close", END)
    .addEdge("ignore", "wait")
    .addEdge("production_start", "wait")
    .addEdge("production_progress", "wait")
    .addEdge("finance_dispatch", "wait")
    .addEdge("sales_delivered", "wait")
    .addEdge("finance_payment", "wait")
    .addEdge("sales_answer", "wait")
    .compile({ checkpointer });
}

export type OrderGraph = ReturnType<typeof buildOrderGraph>;

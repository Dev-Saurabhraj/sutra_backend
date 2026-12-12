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
    // AG2: a deal the agents haggled, and who weaves what
    const option = s.deal?.status === "AGREED" ? s.options.find((x) => x.key === s.chosen) : undefined;
    const partners = option?.sources.filter((x) => x.who === "PARTNER" && x.qty > 0) ?? [];
    const own = option?.sources.filter((x) => x.who === "OWN").reduce((a, x) => a + x.qty, 0) ?? 0;
    const first = s.ask?.targetRate ?? null;
    const deal = option && s.deal?.agreed
      ? {
          hi: `मोलभाव: ${first ? `ख़रीदार ₹${first} से शुरू, ` : ""}₹${s.deal.agreed.price}/पीस पर तय (न्यूनतम ₹${option.floor})` +
            (partners.length ? `। हमारे लूम ${own}, क्लस्टर के ${partners.length} बुनकर ${o.qty - own}` : "") + "। ",
          en: `Deal: ${first ? `buyer opened at ₹${first}, ` : ""}agreed ₹${s.deal.agreed.price}/pc (floor ₹${option.floor})` +
            (partners.length ? `; our looms ${own}, ${partners.length} cluster weavers ${o.qty - own}` : "") + ". ",
        }
      : { hi: "", en: "" };
    const onTime = p?.qtyByWanted ?? o.qty;
    const when2 = !option
      ? when
      : onTime >= o.qty
        ? { hi: `पूरे ${o.qty} ${hiDay(option.deliverBy)} तक`, en: `all ${o.qty} by ${enDay(option.deliverBy)}` }
        : { hi: `${onTime} तारीख़ तक, पूरे ${o.qty} ${hiDay(option.deliverBy)} तक`, en: `${onTime} by the date, all ${o.qty} by ${enDay(option.deliverBy)}` };
    const hi = `🤖 Sutra ने तैयार किया: ${buyer} को ${o.qty} ${o.product.nameHi} ${hiDay(o.wantedBy?.toISOString())} तक चाहिए। ${deal.hi}${when2.hi}। ${buy.hi}। ${money.hi}। मंज़ूर करें तो Sutra एडवांस माँगेगा और माल का ऑर्डर भेजेगा${partners.length ? ", और बुनकरों को काम भेजेगा" : ""}।`;
    const en = `Sutra prepared: ${buyer} wants ${o.qty} ${o.product.name} by ${enDay(o.wantedBy?.toISOString())}. ${deal.en}${when2.en}; ${buy.en}; ${money.en}. Accept and Sutra asks the advance and orders the materials${partners.length ? ", and sends the partner weavers their work" : ""}.`;
    // the owner's plan (floor, margin, who weaves what) is for the owner only: internal keeps it out of the buyer's view
    await this.d.repos.orders.addMessage({ producerId: s.producerId, orderId: o.id, sender: "SUTRA", text: hi, textHi: hi, textEn: en, internal: true });
    await this.d.repos.alerts.create({
      producerId: s.producerId, kind: "ORDER", route: `/order/${o.code}`,
      title: `Plan ready for ${o.code}: ${o.qty} ${o.product.name} for ${buyer}. Accept?`,
      titleHi: `${o.code} का प्लान तैयार: ${buyer}, ${o.qty} ${o.product.nameHi}। मंज़ूर करें?`,
      body: en.slice(0, 480), bodyHi: hi.slice(0, 480),
    });
    await this.log(s, "asked owner", `${deal.en}${when2.en} · ${buy.en} · ${money.en} → waiting for Accept in the app`);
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
        return e.accepted ? ["sales_confirm", "inventory_order", "finance_advance", "production_share"] : "sales_decline";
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
        return s.stage === "NEGOTIATION" ? "sales_negotiate" : "sales_answer";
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
  | "production_progress" | "finance_dispatch" | "sales_delivered" | "finance_close" | "finance_payment" | "sales_answer"
  | "sales_negotiate" | "production_share";

/** After an offer or a reply: agreed → the owner decides; still haggling → wait for the buyer; walked away → end. */
const afterDeal = (s: OrderStateT) => (s.done ? END : s.stage === "OWNER_DECISION" ? "brief_owner" : "wait");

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
    .addNode("finance_options", finance.priceOptions)
    .addNode("sales_offer", sales.offer)
    .addNode("sales_negotiate", sales.negotiate)
    .addNode("production_share", production.share)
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
    .addEdge(["production_plan", "inventory_check", "finance_check"], "finance_options")
    .addEdge("finance_options", "sales_offer")
    // nothing to haggle → straight to the owner (stage still INTAKE); an offer went out → wait for the buyer
    .addConditionalEdges("sales_offer", (s) => (s.done ? END : s.stage === "NEGOTIATION" ? "wait" : "brief_owner"))
    .addConditionalEdges("sales_negotiate", afterDeal)
    .addEdge("brief_owner", "wait")
    .addConditionalEdges("wait", boss.route)
    .addEdge(["sales_confirm", "inventory_order", "finance_advance", "production_share"], "wait")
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

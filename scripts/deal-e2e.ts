// AG2 end-to-end check (Deal desk): a buyer wants more sarees by a date than Rohit's 40 looms can make and haggles on
// WhatsApp. Drives the deal through the running API the way the buyer and the owner would and checks the agents asked
// the cluster, priced options, haggled above the floor (never below the buyer's own price), revised the proforma and
// shared the work after Accept.
//   npm run deal:e2e   (API must be running; npm run demo:prep -- --reset-demo-orders first for a clean log)
//   npm run deal:e2e -- --qty 400 --by "30 Jan" --open 3000 --counter 3200 --final 3350 --from +91…   (the defaults)
// Uses Saanjh Studio (+919700000003) so Kaveri Boutique (live demo) and Neel Textiles (agents:e2e) stay clean.
import { PrismaClient } from "@prisma/client";

const API = process.env.SUTRA_API ?? `http://localhost:${process.env.PORT ?? 4000}`;
const OWNER = "+919800000001";
const arg = (flag: string, fallback: string) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1]! : fallback);
const BUYER = arg("--from", "+919700000003");
const QTY = Number(arg("--qty", "400"));
const BY = arg("--by", "30 Jan"); // as the agents print dates ("30 Jan")
const TARGET = Number(arg("--open", "3000")); // the buyer's opening price per piece
const SECOND = Number(arg("--counter", "3200"));
const FINAL = Number(arg("--final", "3350"));
const OPENING = `Need ${QTY} cotton sarees by ${BY}, best price ${TARGET} per piece`;
const COUNTER = `Can you do ${SECOND}? need all by ${BY}`;
const CLOSE = `${FINAL} for option 1, last price`;
const FALLBACK_CLOSE = "ok done, go ahead";
const MIN_MARGIN_PCT = 10;

type Priced = { key: string; allBy: string; cost: number; floor: number; ask: number };
/** FINANCE "priced options": "WITH_CLUSTER: all by 30 Jan, cost ₹2959.44/pc → floor ₹3290, ask ₹3390 · OWN_LATER: …". */
const pricedOf = (detail: string): Priced[] =>
  [...detail.matchAll(/(\w+): all by ([^,]+), cost ₹([\d.]+)\/pc → floor ₹(\d+), ask ₹(\d+)/g)].map((m) => ({
    key: m[1]!, allBy: m[2]!, cost: Number(m[3]), floor: Number(m[4]), ask: Number(m[5]),
  }));
/** SALES "offered deal" / "countered": "… we offer WITH_CLUSTER ₹3340 / OWN_LATER ₹3200 per piece". */
const offersOf = (detail: string) => new Map([...detail.matchAll(/(\w+) ₹(\d+)/g)].map((m) => [m[1]!, Number(m[2])]));
const ceil10 = (n: number) => Math.ceil(n / 10) * 10;
/** deal-desk's round-2 price, never below the buyer's own price. */
const round2 = (o: Priced, buyer: number) => Math.max(Math.min(o.ask, ceil10(o.floor + (o.ask - o.floor) / 2)), buyer);
const db = new PrismaClient();
let token = "";
let passed = 0;
let reported = false; // fail() already printed why

const ok = (msg: string) => {
  console.log(`  \x1b[32m✔\x1b[0m ${msg}`);
  passed++;
};
const info = (msg: string) => console.log(`    \x1b[2m${msg.replace(/\n/g, "\n    ")}\x1b[0m`);
const fail = (msg: string): never => {
  console.log(`  \x1b[31m✘ ${msg}\x1b[0m`);
  reported = true;
  throw new Error(msg);
};
const rupees = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

const LEAKS = /floor|margin|मार्जिन/i;

/**
 * Log in to the buyer portal as the WhatsApp buyer and read the order and the order list as they would. A buyer with no
 * portal login gets a temporary BUYER login on their buyer record for this check only, removed again right after.
 */
async function buyerSeesNoInternals(code: string) {
  const record = await db.buyer.findFirst({ where: { phone: BUYER }, select: { id: true, name: true } });
  if (!record) return fail(`no buyer record for ${BUYER}`);
  const existing = await db.user.findUnique({ where: { phone: BUYER }, select: { id: true, buyerId: true } });
  if (existing && existing.buyerId !== record.id) return fail(`${BUYER} logs in to another account than its buyer record: can't read its orders`);
  const temp = existing ? null : await db.user.create({ data: { phone: BUYER, role: "BUYER", buyerId: record.id, language: "en" } });
  const owner = token;
  try {
    await call("POST", "/auth/otp/request", { phone: BUYER });
    const s = await call("POST", "/auth/otp/verify", { phone: BUYER, code: process.env.DEV_OTP || "123456" });
    token = s.accessToken ?? s.tokens?.accessToken ?? fail("buyer login failed");
    const view = await call("GET", `/market/orders/${code}`);
    const list = await call("GET", "/market/orders");
    const shown = (view.messages as { text: string; original: string }[]).flatMap((m) => [m.text, m.original]);
    const leaked = shown.filter((t) => LEAKS.test(t));
    if (leaked.length) fail(`buyer portal shows owner-only text on ${code}: ${leaked.map((t) => t.slice(0, 80)).join(" | ")}`);
    const preview = (list.orders as { code: string; lastMessage: { text: string } | null }[]).find((o) => o.code === code)?.lastMessage?.text ?? "";
    if (LEAKS.test(preview)) fail(`buyer's order list previews owner-only text for ${code}: ${preview.slice(0, 80)}`);
    if (!shown.some((t) => t.startsWith("Deal ✅"))) fail(`buyer portal doesn't show the "Deal ✅" message on ${code}`);
    ok(`buyer portal (${record.name}${temp ? ", temporary login" : ""}): ${shown.length / 2} messages on ${code}, no floor, margin or मार्जिन; list preview clean`);
  } finally {
    token = owner;
    if (temp) await db.user.delete({ where: { id: temp.id } });
  }
}

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) fail(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const whatsapp = (text: string) =>
  call("POST", "/webhooks/whatsapp", { entry: [{ changes: [{ value: { messages: [{ from: BUYER.slice(1), type: "text", text: { body: text } }] } }] }] });

type Want = { stage?: string[]; actions?: string[] };

/** Wait until the agents wait for one of these stages, or a journal step with one of these actions appears after `since`. */
async function waitFor(threadId: () => Promise<string | null>, want: Want, since: Date, label: string) {
  for (let i = 0; i < 60; i++) {
    const id = await threadId();
    if (id) {
      const t = await db.agentThread.findUnique({ where: { id } });
      if (t?.status === "FAILED") fail(`${label}: agents FAILED (see API log)`);
      const step = want.actions
        ? await db.agentStep.findFirst({ where: { threadId: id, action: { in: want.actions }, createdAt: { gt: since } }, orderBy: { createdAt: "desc" } })
        : null;
      if (step) return { thread: t!, step };
      if (want.stage && t?.waitingFor && want.stage.includes(t.waitingFor)) return { thread: t, step: null };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return fail(`${label}: timed out after 30 s`);
}

/** The newest step with this action on the thread (any time), or fail. */
async function stepOf(threadId: string, agent: string, action: string, label: string) {
  const s = await db.agentStep.findFirst({ where: { threadId, agent, action }, orderBy: { createdAt: "desc" } });
  return s ?? fail(`${label}: no ${agent} "${action}" step on the thread`);
}

/** What Sutra last told the buyer (English), from the app's order chat. */
async function lastSutraMessage(code: string): Promise<string> {
  const detail = await call("GET", `/orders/${code}`);
  const mine = (detail.messages as { sender: string; text: string; textEn: string | null }[]).filter((m) => m.sender === "SUTRA");
  const last = mine[mine.length - 1];
  return last ? last.textEn ?? last.text : fail(`no Sutra message in the ${code} chat`);
}

/** AG3: the owner's home card (GET /agents/desk). Read-only, owner-only, and never a step's detail or a price floor. */
type Desk = {
  live: number; needsYou: number;
  agents: { agent: string; busy: boolean; lastAction: string | null; at: string | null }[];
  focus: null | { order: string; stage: string | null; at: number; ended: string | null; needsYou: boolean; steps: Record<string, unknown>[] };
};
let floors: number[] = [];
/** One look at the desk, with the privacy checks every look must pass. */
async function deskLook(): Promise<Desk> {
  const d = (await call("GET", "/agents/desk")) as Desk;
  if (d.agents?.length !== 5) fail(`desk: ${d.agents?.length} agents, expected 5`);
  for (const st of d.focus?.steps ?? []) if ("detail" in st) fail(`desk step ${String(st.action)} carries a detail`);
  const json = JSON.stringify(d);
  if (LEAKS.test(json)) fail(`desk JSON mentions floor/margin: ${json.slice(0, 200)}`);
  for (const f of floors) if (new RegExp(`(?<![\\w.])${f}(?![\\w])`).test(json)) fail(`desk JSON contains the floor ₹${f}`);
  return d;
}
/** Look at the desk until it shows what we expect (a step is logged a moment before the thread settles), or fail. */
async function deskUntil(label: string, want: (d: Desk) => boolean): Promise<Desk> {
  let d = await deskLook();
  for (let i = 0; i < 20 && !want(d); i++) {
    await new Promise((r) => setTimeout(r, 500));
    d = await deskLook();
  }
  if (!want(d)) fail(`desk ${label}: ${JSON.stringify({ ...d, agents: undefined })}`);
  return d;
}

async function main() {
  console.log(`\n  Sutra deal desk (AG2) · end-to-end check against ${API} · buyer ${BUYER}\n`);
  const health: { ai?: string } = await fetch(`${API}/health`).then((r) => r.json() as Promise<{ ai?: string }>).catch(() => fail(`API not reachable at ${API}: run npm run dev`));
  ok(`API up (AI: ${health.ai})`);

  await call("POST", "/auth/otp/request", { phone: OWNER });
  const session = await call("POST", "/auth/otp/verify", { phone: OWNER, code: process.env.DEV_OTP || "123456" });
  token = session.accessToken ?? session.tokens?.accessToken;
  if (!token) fail("owner login failed");
  ok("owner logged in (Rohit)");

  // b. the opening: more than 40 looms can make by the date, with a target price
  // this buyer is only for this check: an earlier run left half-way would swallow the new order as a reply
  await db.agentThread.updateMany({ where: { buyerPhone: BUYER, status: { in: ["WAITING", "RUNNING"] } }, data: { status: "DONE", waitingFor: null } });
  let t0 = new Date();
  await whatsapp(OPENING);
  let threadId: string | null = null;
  const thread = async () => {
    threadId ??= (await db.agentThread.findFirst({ where: { buyerPhone: BUYER, createdAt: { gt: t0 } }, orderBy: { createdAt: "desc" } }))?.id ?? null;
    return threadId;
  };
  const opened = await waitFor(thread, { stage: ["NEGOTIATION", "OWNER_DECISION"] }, t0, "buyer order → deal offer");
  if (opened.thread.waitingFor !== "NEGOTIATION") {
    fail(`buyer order → deal offer: agents went to ${opened.thread.waitingFor} without haggling (is the order small enough for 40 looms, or ${rupees(TARGET)} above the ask?)`);
  }
  const code = opened.thread.orderCode ?? fail("buyer order → deal offer: thread has no order code");
  const id = opened.thread.id;
  // AG3: the owner's home follows this order the moment it opens, and the agents show as working
  const desk0 = await deskUntil("after the opening", (d) => d.focus?.order === code && [0, 1].includes(d.focus.at));
  if (!desk0.agents.some((a) => a.busy)) fail("desk after the opening: no agent shows as busy");
  ok(`desk: home follows ${code} at stop ${desk0.focus!.at}, busy: ${desk0.agents.filter((a) => a.busy).map((a) => a.agent).join(", ")}`);
  const asked = await stepOf(id, "PRODUCTION", "asked cluster", "plan");
  const priced = await stepOf(id, "FINANCE", "priced options", "plan");
  await stepOf(id, "SALES", "offered deal", "offer");
  ok(`WhatsApp "${OPENING}" → ${code}: cluster asked, options priced, offer sent (waiting for the buyer)`);
  info(`🏭 ${asked.detail}`);
  info(`💰 ${priced.detail}`);
  info(`💬 to buyer: ${await lastSutraMessage(code)}`);

  // round 1: every option at its ask, and option 1 = ALL on time with the cluster
  const options = pricedOf(priced.detail);
  floors = options.map((o) => o.floor);
  await deskLook();
  const cluster = options.find((o) => o.key === "WITH_CLUSTER") ?? fail(`no WITH_CLUSTER option priced (${priced.detail})`);
  if (cluster.allBy !== BY) fail(`WITH_CLUSTER delivers all by ${cluster.allBy}, not ${BY}: the cluster can't cover the gap`);
  const offered = offersOf((await stepOf(id, "SALES", "offered deal", "offer")).detail);
  for (const o of options) if (offered.get(o.key) !== o.ask) fail(`round 1 offers ${o.key} at ₹${offered.get(o.key)}, its ask is ₹${o.ask}`);
  if (!(await lastSutraMessage(code)).includes(`1) All ${QTY} by ${BY}`)) fail(`option 1 in the offer is not "All ${QTY} by ${BY}"`);
  ok(`round 1: ${options.map((o) => `${o.key} ₹${o.ask} (floor ₹${o.floor}, all by ${o.allBy})`).join(" · ")}`);

  // c. the buyer haggles: round 2 halves the way to the floor, never below the buyer's price
  t0 = new Date();
  await whatsapp(COUNTER);
  const c = await waitFor(thread, { actions: ["countered", "deal agreed", "walked away"] }, t0, "buyer's counter");
  if (c.step?.action === "walked away") fail(`buyer's counter: agents walked away (${c.step.detail})`);
  ok(`WhatsApp "${COUNTER}" → Sales ${c.step!.action}`);
  info(`💬 ${c.step!.detail}`);
  const second = await lastSutraMessage(code);
  info(`💬 to buyer: ${second}`);
  if (c.step!.action === "countered") {
    const offers = offersOf(c.step!.detail.split("→")[1] ?? c.step!.detail);
    for (const o of options) {
      const got = offers.get(o.key);
      if (got === undefined) continue;
      if (got < SECOND) fail(`round 2 undercuts the buyer: ${o.key} ₹${got} < their ₹${SECOND}`);
      if (got !== round2(o, SECOND)) fail(`round 2 offers ${o.key} at ₹${got}, expected ₹${round2(o, SECOND)}`);
    }
    const atTheirs = [...offers.values()].some((v) => v === SECOND);
    const line = atTheirs ? `${rupees(SECOND)}/pc works only with the later delivery` : `We can't do ${rupees(SECOND)}/pc`;
    if (!second.includes(line)) fail(`round 2 message lacks "${line}"`);
    ok(`round 2: ${[...offers].map(([k, v]) => `${k} ₹${v}`).join(" · ")}, none below the buyer's ₹${SECOND}`);
    await deskUntil("while haggling", (d) => d.focus?.order === code && d.focus.stage === "NEGOTIATION" && d.focus.at === 1);
    ok("desk while haggling: stage NEGOTIATION, journey on Bargain");

    // d. the buyer names a last price for option 1; at or above that option's floor it is a deal at the buyer's price
    t0 = new Date();
    await whatsapp(CLOSE);
    const d = await waitFor(thread, { actions: ["deal agreed", "countered", "walked away"] }, t0, "buyer's last price");
    if (d.step?.action === "walked away") fail(`buyer's last price: agents walked away (${d.step.detail})`);
    if (FINAL >= cluster.floor && d.step?.action !== "deal agreed") fail(`₹${FINAL} ≥ floor ₹${cluster.floor} but Sales ${d.step?.action}: ${d.step?.detail}`);
    if (d.step?.action === "countered") {
      info(`💬 ${d.step.detail}`);
      t0 = new Date();
      await whatsapp(FALLBACK_CLOSE);
      const e = await waitFor(thread, { actions: ["deal agreed", "walked away"] }, t0, "buyer agrees");
      if (e.step?.action === "walked away") fail(`buyer agrees: agents walked away (${e.step.detail})`);
    }
    ok(`WhatsApp "${CLOSE}" → Sales deal agreed`);
  }
  await waitFor(thread, { stage: ["OWNER_DECISION"] }, new Date(), "deal agreed → owner");
  const agreedStep = await stepOf(id, "SALES", "deal agreed", "deal agreed → owner");
  await stepOf(id, "ORCHESTRATOR", "asked owner", "deal agreed → owner");
  info(`🤝 ${agreedStep.detail}`);
  const deskDeal = await deskUntil("after the deal", (d) => d.focus?.order === code && d.focus.at === 2 && d.focus.needsYou && d.needsYou >= 1);
  if (!deskDeal.focus!.steps.some((st) => st.action === "deal agreed")) {
    fail(`desk after the deal: last steps lack "deal agreed": ${deskDeal.focus!.steps.map((st) => st.action).join(", ")}`);
  }
  ok(`desk after the deal: needs you (${deskDeal.needsYou}), journey on Your OK, "deal agreed" in the last steps`);
  // the newest Sutra row is now the owner's plan (internal); what the buyer was told is the last row they can see
  const told = await db.message.findFirst({ where: { order: { code }, sender: "SUTRA", internal: false }, orderBy: { createdAt: "desc" } });
  info(`💬 to buyer: ${told?.textEn ?? "-"}`);
  info(`📋 owner only: ${await lastSutraMessage(code)}`);

  const detail = await call("GET", `/orders/${code}`);
  const agreed = Number(detail.order.rate);
  if (!(agreed >= TARGET)) fail(`agreed price ${rupees(agreed)} is below the buyer's own opening ${rupees(TARGET)}`);
  const agreedKey = /^(\w+):/.exec(agreedStep.detail)?.[1];
  const agreedOption = options.find((o) => o.key === agreedKey);
  if (agreedOption && agreed < agreedOption.floor) fail(`agreed ${rupees(agreed)} is below the ${agreedKey} floor ₹${agreedOption.floor}`);
  const marginPct = Number(/margin (-?[\d.]+)%/.exec(agreedStep.detail)?.[1] ?? NaN);
  if (!(marginPct >= MIN_MARGIN_PCT)) fail(`deal margin ${marginPct}% is below ${MIN_MARGIN_PCT}%`);
  if (agreedKey === "WITH_CLUSTER" && detail.order.promisedQtyByWanted !== QTY) {
    fail(`WITH_CLUSTER deal promises ${detail.order.promisedQtyByWanted} by ${BY}, not all ${QTY}`);
  }
  ok(`deal: ${agreedKey} at ${rupees(agreed)}/pc (floor ₹${agreedOption?.floor ?? "?"}), margin ${marginPct}% ≥ ${MIN_MARGIN_PCT}%`);

  // what Rohit sees BEFORE Accept: the deal's real margin (partners' pay counted) and its split, not the own-loom ones
  type Split = { own: number; cluster: number; makers: number; from: string; partners: { maker: string; qty: number }[] };
  const before: Split | null = detail.dealSplit;
  if (!before) fail(`owner detail of ${code} has no dealSplit before Accept`);
  if (before!.from !== "plan" || before!.own + before!.cluster !== QTY) fail(`dealSplit before Accept: ${JSON.stringify(before)}`);
  const shownPct = Number(detail.price?.margin?.pct);
  if (!(Math.abs(shownPct - marginPct) <= 0.1)) fail(`owner sees margin ${shownPct}% before Accept, the deal is ${marginPct}%`);
  ok(`before Accept the owner sees the deal: margin ${shownPct}% (deal ${marginPct}%), own ${before!.own} + cluster ${before!.cluster} (${before!.makers} makers)`);
  const proformas = (detail.invoices as { kind: string; number: string }[]).filter((i) => i.kind === "PROFORMA");
  if (proformas.length !== 2) fail(`expected 2 proforma invoices (first + revised), found ${proformas.length}`);
  const revised = await db.invoice.findFirst({ where: { number: proformas[1]!.number, order: { code } } });
  if (!revised || Number(revised.rate) !== agreed) fail(`revised proforma ${proformas[1]!.number} is at ${rupees(Number(revised?.rate))}, order rate is ${rupees(agreed)}`);
  ok(`order rate = agreed ${rupees(agreed)}/pc, revised proforma ${proformas[1]!.number} issued, owner asked`);

  // e. the owner accepts
  t0 = new Date();
  await call("POST", `/orders/${code}/respond`, { accept: true });
  await waitFor(thread, { stage: ["ADVANCE"] }, t0, "Accept → kickoff");
  ok("owner Accept → buyer confirmed, materials checked, advance asked");
  const deskAfter = await deskUntil("after Accept", (d) => d.focus?.order === code && d.focus.at >= 3 && !d.focus.needsYou);
  ok(`desk after Accept: journey at stop ${deskAfter.focus!.at}, no longer waiting for you`);

  const group = `DEAL-${code}`;
  const partners = await db.order.findMany({
    where: { parentCode: group, NOT: { code } },
    select: { code: true, qty: true, channel: true, status: true, quoteNote: true, producer: { select: { businessName: true, slug: true } } },
    orderBy: { code: "asc" },
  });
  const shared = await db.agentStep.findFirst({ where: { threadId: id, agent: "PRODUCTION", action: "shared work" } });
  if (shared || partners.length) {
    if (!shared) fail(`partner orders exist under ${group} but no PRODUCTION "shared work" step`);
    if (!partners.length) fail(`PRODUCTION "shared work" logged but no partner orders with parentCode ${group}`);
    const own = await db.order.findUnique({ where: { code }, select: { parentCode: true } });
    if (own?.parentCode !== group) fail(`${code} parentCode is ${own?.parentCode ?? "empty"}, expected ${group}`);
    for (const p of partners) {
      if (p.producer.slug === "rohit") fail(`${p.code} under ${group} belongs to Rohit, not a partner`);
      if (p.channel !== "DIRECT" || p.status !== "QUOTED") fail(`${p.code} is ${p.channel}/${p.status}, expected DIRECT/QUOTED`);
      if (!p.quoteNote?.includes(code)) fail(`${p.code} quote note doesn't mention ${code}`);
    }
    ok(`${partners.length} partner weaver${partners.length === 1 ? "" : "s"} got work orders: ${partners.map((p) => `${p.producer.businessName} ${p.qty}`).join(", ")}`);
    const clusterQty = partners.reduce((a, p) => a + p.qty, 0);
    if (clusterQty > QTY) fail(`partners got ${clusterQty}, more than the ${QTY} ordered`);
    ok(`split: Rohit's looms ${QTY - clusterQty} + cluster ${clusterQty} = ${QTY}`);
    const after = (await call("GET", `/orders/${code}`)) as { dealSplit: Split | null; price: { margin: { pct: number } } | null };
    if (after.dealSplit?.from !== "orders" || after.dealSplit.cluster !== Math.min(QTY, clusterQty)) fail(`dealSplit after Accept: ${JSON.stringify(after.dealSplit)}`);
    if (after.dealSplit.cluster !== before!.cluster) fail(`the work orders (${after.dealSplit.cluster}) differ from the agreed split (${before!.cluster})`);
    if (!(Math.abs(Number(after.price?.margin.pct) - shownPct) <= 0.1)) fail(`margin moved at Accept: ${shownPct}% → ${after.price?.margin.pct}%`);
    ok(`after Accept the split comes from the work orders and matches the deal (${after.dealSplit.own} + ${after.dealSplit.cluster}), margin unchanged`);
    info(`🏭 ${shared!.detail}`);
  } else {
    ok("agreed option is own looms only: no partner work orders");
  }

  // g. what the buyer can read in the portal: never our floor or margin (owner-only notes, Sutra's Hindi lines for the owner)
  await buyerSeesNoInternals(code);

  // f. one line for the demo
  const pct = Math.round(((agreed - TARGET) / TARGET) * 1000) / 10;
  const said = /margin[^0-9-]*(-?\d+(?:\.\d+)?)\s*%/i.exec(agreedStep.detail)?.[1];
  const margin = said ? `${said}% margin` : detail.price ? `${detail.price.margin.pct}% own-loom margin` : "margin n/a";
  const who = partners.length ? `${partners.length} partner${partners.length === 1 ? "" : "s"} (${partners.reduce((a, p) => a + p.qty, 0)} pcs)` : "no partners";
  const total = await db.agentStep.count({ where: { threadId: id } });
  console.log(`\n  \x1b[1;32mPASS\x1b[0m  ${passed} checks · ${code} · buyer opened ${rupees(TARGET)} → agreed ${rupees(agreed)} (+${pct}%) · ${margin} · ${who} · ${total} agent steps\n`);
}

main()
  .catch((e: unknown) => {
    if (!reported) console.log(`  \x1b[31m✘ ${e instanceof Error ? e.message : String(e)}\x1b[0m`);
    console.log(`\n  \x1b[1;31mFAIL\x1b[0m after ${passed} checks\n`);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());

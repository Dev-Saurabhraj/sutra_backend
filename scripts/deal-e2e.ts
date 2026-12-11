// AG2 end-to-end check (Deal desk): a buyer wants more sarees by a date than Rohit's 40 looms can make and haggles on
// WhatsApp. Drives the deal through the running API the way the buyer and the owner would and checks the agents asked
// the cluster, priced options, haggled above the floor, revised the proforma and shared the work after Accept.
//   npm run deal:e2e   (API must be running; npm run demo:prep first for a clean log)
// Uses Saanjh Studio (+919700000003) so Kaveri Boutique (live demo) and Neel Textiles (agents:e2e) stay clean.
import { PrismaClient } from "@prisma/client";

const API = process.env.SUTRA_API ?? `http://localhost:${process.env.PORT ?? 4000}`;
const OWNER = "+919800000001";
const BUYER = process.argv.includes("--from") ? process.argv[process.argv.indexOf("--from") + 1]! : "+919700000003";
const TARGET = 2800; // the buyer's opening price per piece
const OPENING = `Need 500 cotton sarees by 30 Dec, best price ${TARGET} per piece`;
const COUNTER = "Can you do 2950? need all by 30 Dec";
const CLOSE = "ok done, go ahead";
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
  const asked = await stepOf(id, "PRODUCTION", "asked cluster", "plan");
  const priced = await stepOf(id, "FINANCE", "priced options", "plan");
  await stepOf(id, "SALES", "offered deal", "offer");
  ok(`WhatsApp "${OPENING}" → ${code}: cluster asked, options priced, offer sent (waiting for the buyer)`);
  info(`🏭 ${asked.detail}`);
  info(`💰 ${priced.detail}`);
  info(`💬 to buyer: ${await lastSutraMessage(code)}`);

  // c. the buyer haggles
  t0 = new Date();
  await whatsapp(COUNTER);
  const c = await waitFor(thread, { actions: ["countered", "deal agreed", "walked away"] }, t0, "buyer's counter");
  if (c.step?.action === "walked away") fail(`buyer's counter: agents walked away (${c.step.detail})`);
  ok(`WhatsApp "${COUNTER}" → Sales ${c.step!.action}`);
  info(`💬 ${c.step!.detail}`);
  info(`💬 to buyer: ${await lastSutraMessage(code)}`);

  // d. the buyer agrees (only if the agents countered)
  if (c.step!.action === "countered") {
    t0 = new Date();
    await whatsapp(CLOSE);
    const d = await waitFor(thread, { actions: ["deal agreed", "walked away"] }, t0, "buyer agrees");
    if (d.step?.action === "walked away") fail(`buyer agrees: agents walked away (${d.step.detail})`);
    ok(`WhatsApp "${CLOSE}" → Sales deal agreed`);
  }
  await waitFor(thread, { stage: ["OWNER_DECISION"] }, new Date(), "deal agreed → owner");
  const agreedStep = await stepOf(id, "SALES", "deal agreed", "deal agreed → owner");
  await stepOf(id, "ORCHESTRATOR", "asked owner", "deal agreed → owner");
  info(`🤝 ${agreedStep.detail}`);

  const detail = await call("GET", `/orders/${code}`);
  const agreed = Number(detail.order.rate);
  if (!(agreed >= TARGET)) fail(`agreed price ${rupees(agreed)} is below the buyer's own opening ${rupees(TARGET)}`);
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
    info(`🏭 ${shared!.detail}`);
  } else {
    ok("agreed option is own looms only: no partner work orders");
  }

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

// AG1 end-to-end check: drives one WhatsApp order from message to payment through the running API, the way the
// buyer and the owner would, and checks the agents did each step.   npm run agents:e2e   (API must be running)
// Uses Neel Textiles (+919700000002) so Kaveri Boutique stays clean for the live demo.
import { PrismaClient } from "@prisma/client";

// a UTR belongs to one payment, so every run pays with its own (fixed prefixes, so demo-prep can clear the alerts)
const RUN = String(Date.now()).slice(-6);
const ADVANCE_UTR = `412345${RUN}`;
const BALANCE_UTR = `998877${RUN}`;
const API = process.env.SUTRA_API ?? `http://localhost:${process.env.PORT ?? 4000}`;
const OWNER = "+919800000001";
const BUYER = process.argv.includes("--from") ? process.argv[process.argv.indexOf("--from") + 1]! : "+919700000002";
const MESSAGE = "Hello, we need 30 chanderi dupattas by 10 Jan";
const db = new PrismaClient();
let token = "";
let passed = 0;

const ok = (msg: string) => {
  console.log(`  \x1b[32m✔\x1b[0m ${msg}`);
  passed++;
};
const fail = (msg: string): never => {
  console.log(`  \x1b[31m✘ ${msg}\x1b[0m`);
  throw new Error(msg);
};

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

/** Wait until the agents reach a stage (or finish), or a journal step with this action appears. */
async function waitFor(threadId: () => Promise<string | null>, want: { stage?: string; action?: string; done?: boolean }, since: Date, label: string) {
  for (let i = 0; i < 60; i++) {
    const id = await threadId();
    if (id) {
      const t = await db.agentThread.findUnique({ where: { id } });
      if (t?.status === "FAILED") fail(`${label}: agents FAILED (see API log)`);
      const step = want.action ? await db.agentStep.findFirst({ where: { threadId: id, action: want.action, createdAt: { gt: since } } }) : null;
      if ((want.stage && t?.waitingFor === want.stage) || (want.done && t?.status === "DONE") || step) return t!;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return fail(`${label}: timed out after 30 s`);
}

async function main() {
  console.log(`\n  Sutra agents · end-to-end check against ${API}\n`);
  const health = await fetch(`${API}/health`).then((r) => r.json() as Promise<{ ai?: string }>).catch(() => fail(`API not reachable at ${API}: run npm run dev`));
  ok(`API up (AI: ${health.ai})`);

  await call("POST", "/auth/otp/request", { phone: OWNER });
  const session = await call("POST", "/auth/otp/verify", { phone: OWNER, code: process.env.DEV_OTP || "123456" });
  token = session.accessToken ?? session.tokens?.accessToken;
  if (!token) fail("owner login failed");
  ok("owner logged in (Rohit)");

  // this buyer is only for this check: an earlier run left half-way would swallow the new order as a reply
  await db.agentThread.updateMany({ where: { buyerPhone: BUYER, status: { in: ["WAITING", "RUNNING"] } }, data: { status: "DONE", waitingFor: null } });
  let t0 = new Date();
  await whatsapp(MESSAGE);
  let threadId: string | null = null;
  const thread = async () => {
    threadId ??= (await db.agentThread.findFirst({ where: { buyerPhone: BUYER, createdAt: { gt: t0 } }, orderBy: { createdAt: "desc" } }))?.id ?? null;
    return threadId;
  };
  let t = await waitFor(thread, { stage: "OWNER_DECISION", action: "offered deal" }, t0, "buyer order → plan");
  if (t.waitingFor !== "OWNER_DECISION") {
    // AG2: the looms are booked, so the deal desk offered options first; the buyer takes option 1
    const t1 = new Date();
    await whatsapp("ok, option 1");
    t = await waitFor(thread, { stage: "OWNER_DECISION" }, t1, "deal → plan");
    ok("looms booked → deal desk offered options; buyer took option 1 → deal agreed");
  }
  const code = t.orderCode!;
  const steps = await db.agentStep.findMany({ where: { threadId: t.id }, select: { agent: true } });
  const agents = new Set(steps.map((s) => s.agent));
  for (const a of ["ORCHESTRATOR", "SALES", "PRODUCTION", "INVENTORY", "FINANCE"]) if (!agents.has(a)) fail(`${a} did not take part in the plan`);
  ok(`WhatsApp "${MESSAGE}" → ${code} opened, all 5 agents planned, owner asked`);
  const detail = await call("GET", `/orders/${code}`);
  if (!detail.messages.some((m: { sender: string }) => m.sender === "SUTRA")) fail("no Sutra message in the order chat");
  ok("plan is in the app's order chat (sender SUTRA)");

  t0 = new Date();
  await call("POST", `/orders/${code}/respond`, { accept: true });
  const afterAccept = await waitFor(thread, { stage: "ADVANCE" }, t0, "Accept → kickoff");
  ok(`owner Accept → buyer confirmed, materials checked, advance asked (waiting for ${afterAccept.waitingFor})`);

  t0 = new Date();
  await whatsapp(`Advance paid, UTR ${ADVANCE_UTR}`);
  await waitFor(thread, { action: "advance claimed" }, t0, "buyer's advance UTR");
  ok("buyer's UTR recorded, owner alerted to check the bank");

  t0 = new Date();
  await call("POST", `/orders/${code}/advance/received`, {});
  await waitFor(thread, { stage: "PRODUCTION" }, t0, "advance confirmed → production");
  ok("owner confirmed advance → production started, buyer told");

  t0 = new Date();
  const productId = detail.order.product.id;
  const stock = (await call("GET", `/orders/${code}`)).order.product.stock as number;
  await call("POST", `/inventory/products/${productId}/produce`, { qty: Math.max(1, detail.order.qty - stock) });
  await waitFor(thread, { stage: "DISPATCH" }, t0, "production → ready");
  ok("production recorded → order ready, owner asked to dispatch");

  t0 = new Date();
  await call("POST", `/orders/${code}/dispatch`, { transporter: "VRL Logistics", lrNumber: "E2E-LR-1", vehicleNo: "MP04HB2211" });
  await waitFor(thread, { stage: "PAYMENT" }, t0, "dispatch → invoice");
  ok("dispatched → invoice, e-way bill check, balance link sent");

  // a UTR belongs to one payment: the advance's reference sent again for the balance is refused, not alerted
  t0 = new Date();
  await whatsapp(`Goods received, balance paid UTR ${ADVANCE_UTR}`);
  await waitFor(thread, { action: "refused UTR" }, t0, "a reused UTR refused");
  ok("the advance's UTR sent again for the balance → refused, buyer asked for the right one");

  t0 = new Date();
  await whatsapp(`Goods received, balance paid UTR ${BALANCE_UTR}`);
  await waitFor(thread, { action: "payment claimed" }, t0, "buyer's balance UTR");
  ok("buyer's balance UTR recorded, owner alerted");

  t0 = new Date();
  const invoice = (await call("GET", `/orders/${code}`)).invoices.find((i: { kind: string }) => i.kind !== "PROFORMA");
  const { entries } = await call("GET", "/khata");
  const entry = entries.find((e: { invoiceNo: string | null }) => e.invoiceNo === invoice?.number);
  if (!entry) fail(`no open khata entry for ${invoice?.number}`);
  await call("POST", `/khata/${entry.id}/settle`, {});
  await waitFor(thread, { done: true }, t0, "khata settled → close");
  ok(`khata settled → ${code} closed by the agents`);

  const total = await db.agentStep.count({ where: { threadId: threadId! } });
  console.log(`\n  \x1b[1;32mPASS\x1b[0m  ${passed} checks · ${code} · ${total} agent steps (see npm run agents:watch -- --all)\n`);
}

main()
  .catch(() => {
    console.log(`\n  \x1b[1;31mFAIL\x1b[0m after ${passed} checks\n`);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());

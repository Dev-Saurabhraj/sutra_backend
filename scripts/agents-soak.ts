// Soak and chaos test for the order agents (AG1 + AG2 deal desk).
//   npm run agents:soak                 rules brain only (saves the free AI quota for the demo)
//   npm run agents:soak -- --ai         with the real brain chain (Groq/Gemini → Claude → rules)
//   npm run agents:soak -- --keep       leave the soak's data in place to inspect it (clean later with --clean)
//   npm run agents:soak -- --clean      only remove what earlier soak runs left behind
//
// It starts its OWN API on :4100 (--port N to change) and kills and restarts only that one: the dev server on :4000
// and Docker are never touched. Buyers are +91960000xxxx, so nothing here mixes with the demo's buyers. It never
// records production, dispatch or khata settlements: "stock.materialsConsumed" resumes every waiting order of the
// business, which would move the live demo's order. At the end it deletes every order, partner order, thread, step,
// checkpoint, alert, message, proforma, purchase order and buyer it made.
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";

const argOf = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const PORT = Number(argOf("--port") ?? 4100);
const API = `http://localhost:${PORT}`;
const USE_AI = process.argv.includes("--ai");
const KEEP = process.argv.includes("--keep");
const CLEAN_ONLY = process.argv.includes("--clean");
const WAIT_MS = USE_AI ? 120_000 : 45_000;
const LEASE_MS = 4000; // our instance's lease: work it was doing is picked up this soon after a kill
const OWNER = "+919800000001";
const PREFIX = "+91960000";
const RUN = String(Date.now()).slice(-6);
const UTR_A = `771100${RUN}`; // 12 digits, like a real UPI reference
const UTR_B = `771200${RUN}`;
const BACKEND = fileURLToPath(new URL("..", import.meta.url));
const LOG = join(tmpdir(), `sutra-soak-api-${PORT}.log`);
const phone = (n: number) => `${PREFIX}${String(n).padStart(4, "0")}`;

const db = new PrismaClient();
let api: ChildProcess | null = null;
let token = "";
const failures: { what: string; repro: string }[] = [];
const notes: string[] = [];
let passed = 0;
const supplierOrderIds = new Set<string>();

const C = { g: "\x1b[32m", r: "\x1b[31m", y: "\x1b[33m", d: "\x1b[2m", b: "\x1b[1m", x: "\x1b[0m" };
const ok = (msg: string) => {
  passed++;
  console.log(`  ${C.g}✔${C.x} ${msg}`);
};
const bad = (what: string, repro: string) => {
  failures.push({ what, repro });
  console.log(`  ${C.r}✘ ${what}${C.x}\n    ${C.d}repro: ${repro}${C.x}`);
};
const check = (cond: unknown, msg: string, repro: string) => (cond ? ok(msg) : bad(msg, repro));
const note = (msg: string) => {
  notes.push(msg);
  console.log(`  ${C.y}•${C.x} ${msg}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const section = (title: string) => console.log(`\n${C.b}${title}${C.x}`);

// ------------------------------------------------------------------ our own API

async function healthy(): Promise<boolean> {
  try {
    return (await fetch(`${API}/health`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

async function startApi() {
  const log = createWriteStream(LOG, { flags: "a" });
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(PORT), WHATSAPP_PHONE_NUMBER_ID: "", WHATSAPP_TOKEN: "", SUTRA_AGENTS: "on", AGENT_LEASE_MS: String(LEASE_MS) };
  if (!USE_AI) Object.assign(env, { SUTRA_AI: "off", ANTHROPIC_API_KEY: "" });
  api = spawn(process.execPath, ["--import", "tsx", "--env-file-if-exists=.env", "src/server.ts"], { cwd: BACKEND, env, stdio: ["ignore", "pipe", "pipe"] });
  api.stdout?.pipe(log);
  api.stderr?.pipe(log);
  let exited = false;
  api.once("exit", () => (exited = true));
  for (let i = 0; i < 120; i++) {
    if (exited) throw new Error(`soak API exited while starting: see ${LOG}`);
    if (await healthy()) return;
    await sleep(500);
  }
  throw new Error(`soak API did not come up on :${PORT} in 60 s: see ${LOG}`);
}

/** Pull the plug: no graceful shutdown, so whatever the agents were doing is cut off mid-way. */
async function killApi() {
  const p = api;
  api = null;
  if (!p || p.exitCode !== null) return;
  const gone = new Promise((r) => p.once("exit", r));
  p.kill("SIGKILL");
  await gone;
}

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const whatsapp = (from: string, text: string, id?: string) =>
  call("POST", "/webhooks/whatsapp", { entry: [{ changes: [{ value: { messages: [{ ...(id ? { id } : {}), from: from.slice(1), type: "text", text: { body: text } }] } }] }] });

async function login() {
  await call("POST", "/auth/otp/request", { phone: OWNER });
  const s = await call("POST", "/auth/otp/verify", { phone: OWNER, code: process.env.DEV_OTP || "123456" });
  token = s.accessToken ?? s.tokens?.accessToken ?? "";
  if (!token) throw new Error("owner login failed");
}

// ------------------------------------------------------------------ waiting on the agents

type Thread = NonNullable<Awaited<ReturnType<typeof db.agentThread.findUnique>>>;

/** The buyer's newest thread created after `since`. */
const latest = (from: string, since: Date) =>
  db.agentThread.findFirst({ where: { buyerPhone: from, createdAt: { gt: since } }, orderBy: { createdAt: "desc" } });

/** Poll until the thread settles (WAITING/DONE/FAILED) and `want` holds; null on timeout. */
async function settle(get: () => Promise<Thread | null>, want: (t: Thread) => boolean = () => true, ms = WAIT_MS): Promise<Thread | null> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await get();
    if (t && t.status !== "RUNNING" && (t.status === "FAILED" || want(t))) return t;
    await sleep(300);
  }
  return null;
}

const byId = (id: string) => () => db.agentThread.findUnique({ where: { id } });
const stepSince = (threadId: string, action: string, since: Date) => db.agentStep.findFirst({ where: { threadId, action, createdAt: { gt: since } } });
/** SALES "offered deal" / "countered": "… buyer ₹3200 → we offer WITH_CLUSTER ₹3380 / OWN_LATER ₹3200 per piece". */
const offersIn = (detail: string) => new Map([...(detail.split("→")[1] ?? detail).matchAll(/(\w+) ₹(\d+)/g)].map((m) => [m[1]!, Number(m[2])]));
const buyerIn = (detail: string) => Number(/buyer ₹(\d+) →/.exec(detail)?.[1] ?? NaN);
const describe = (t: Thread | null) => (t ? `${t.status}${t.waitingFor ? `/${t.waitingFor}` : ""}${t.orderCode ? ` ${t.orderCode}` : ""}` : "no thread");

/** New order from a new buyer → wait until the owner (or the deal desk) has something to answer. */
async function newOrder(from: string, text: string, label: string) {
  const t0 = new Date();
  await whatsapp(from, text);
  let t = await settle(() => latest(from, t0));
  if (t?.waitingFor === "NEGOTIATION") {
    const t1 = new Date();
    await whatsapp(from, "ok, option 1");
    t = await settle(byId(t.id), (x) => x.updatedAt > t1);
  }
  check(t && t.status !== "FAILED" && t.orderCode, `${label}: "${text}" → ${describe(t)}`, `${from} sends "${text}" (then "ok, option 1" if offered options)`);
  return t;
}

/** Owner taps Accept; returns once the agents ask for the advance. Records any purchase orders this caused. */
async function accept(t: Thread, label: string) {
  const before = new Set((await db.supplierOrder.findMany({ select: { id: true } })).map((s) => s.id));
  const t0 = new Date();
  await call("POST", `/orders/${t.orderCode}/respond`, { accept: true });
  const after = await settle(byId(t.id), (x) => x.updatedAt > t0 && x.waitingFor !== "OWNER_DECISION");
  if (await db.agentStep.findFirst({ where: { threadId: t.id, action: "purchase order sent" } })) {
    for (const s of await db.supplierOrder.findMany({ where: { createdAt: { gte: t0 } }, select: { id: true } })) if (!before.has(s.id)) supplierOrderIds.add(s.id);
  }
  check(after?.waitingFor === "ADVANCE", `${label}: owner Accept on ${t.orderCode} → ${describe(after)}`, `POST /orders/${t.orderCode}/respond {accept:true} while WAITING/OWNER_DECISION`);
  return after;
}

// ------------------------------------------------------------------ scenarios

async function scenarios() {
  const demo = await db.agentThread.findMany({ where: { status: "WAITING", NOT: { buyerPhone: { startsWith: PREFIX } } }, select: { id: true, orderCode: true, waitingFor: true, updatedAt: true } });

  section("1 · normal order → deal → Accept → advance UTR");
  const A = phone(1);
  const a = await newOrder(A, "Need 6 chanderi dupattas by 20 Feb", "normal order");
  let aAdv: Thread | null = null;
  if (a?.waitingFor === "OWNER_DECISION") aAdv = await accept(a, "normal order");
  if (aAdv?.waitingFor === "ADVANCE") {
    const t0 = new Date();
    await whatsapp(A, `Advance paid, UTR ${UTR_A}`);
    await settle(byId(aAdv.id), (x) => x.updatedAt > t0);
    check(await stepSince(aAdv.id, "advance claimed", t0), `advance UTR ${UTR_A} → "advance claimed"`, `${A} at ADVANCE sends "Advance paid, UTR ${UTR_A}"`);
  }

  section("2 · haggle hard, then walk away");
  const B = phone(2);
  let t0 = new Date();
  await whatsapp(B, "Need 40 cotton sarees by 10 Jan, best price 900 per piece");
  let b = await settle(() => latest(B, t0));
  check(b && b.status !== "FAILED", `opening lowball → ${describe(b)}`, `${B} sends "Need 40 cotton sarees by 10 Jan, best price 900 per piece"`);
  for (const say of ["can you do 950? final", "1000 last price, otherwise we go elsewhere", "no thanks, too costly. cancel"]) {
    if (!b || b.status !== "WAITING") break;
    t0 = new Date();
    await whatsapp(B, say);
    b = await settle(byId(b.id), (x) => x.updatedAt > t0);
    check(b && b.status !== "FAILED", `"${say}" → ${describe(b)}`, `${B} haggling, sends "${say}"`);
  }
  if (b?.orderCode) {
    const o = await db.order.findUnique({ where: { code: b.orderCode }, select: { status: true } });
    const walked = await db.agentStep.findFirst({ where: { threadId: b.id, action: { in: ["walked away", "countered", "priced options"] } } });
    check(walked, `deal desk took part (${o?.status}, thread ${describe(b)})`, `${B}: lowball then three counters`);
    if (b.status === "WAITING" && b.waitingFor === "NEGOTIATION") note(`after "cancel" the thread still waits for NEGOTIATION on ${b.orderCode} (order ${o?.status}): offer stays open 3 days`);
  }

  section("3 · gibberish from a stranger");
  const G = phone(3);
  t0 = new Date();
  await whatsapp(G, "asdf ??? kya hai yeh 🙏🙏");
  const g = await settle(() => latest(G, t0), () => true, 20_000);
  check(!g || g.status !== "FAILED", `gibberish → ${describe(g)}`, `${G} (new) sends "asdf ??? kya hai yeh 🙏🙏"`);
  check(!g?.orderCode, "gibberish opened no order", `${G} sends gibberish; expect no Order row`);

  section("4 · UTR before any order");
  const U = phone(4);
  t0 = new Date();
  await whatsapp(U, `Paid advance UTR ${UTR_B}`);
  const u = await settle(() => latest(U, t0), () => true, 20_000);
  check(!u || u.status !== "FAILED", `UTR with no order → ${describe(u)}`, `${U} (new) sends "Paid advance UTR ${UTR_B}"`);
  check(!u?.orderCode, "a lone UTR opened no order", `${U} sends only a UTR; expect no Order row`);

  section("5 · second order from the same phone while the first waits");
  if (aAdv?.waitingFor === "ADVANCE") {
    const a2 = await newOrder(A, "Also need 4 chanderi dupattas by 1 Mar", "second order");
    const first = await db.agentThread.findUnique({ where: { id: aAdv.id } });
    check(a2 && a2.id !== aAdv.id && a2.orderCode !== aAdv.orderCode, `second order got its own thread and order (${a2?.orderCode})`, `${A} at ADVANCE on ${aAdv.orderCode} sends a new "need …" order`);
    check(first?.status === "WAITING" && first.waitingFor === "ADVANCE", `first order untouched (${describe(first)})`, `as above; first thread should stay WAITING/ADVANCE`);

    section("6 · same UTR from a second order (a reused payment reference)");
    let a2Adv: Thread | null = null;
    if (a2?.waitingFor === "OWNER_DECISION") a2Adv = await accept(a2, "second order");
    if (a2Adv?.waitingFor === "ADVANCE") {
      t0 = new Date();
      await whatsapp(A, `Advance paid for the dupattas, UTR ${UTR_A}`);
      await settle(byId(a2Adv.id), (x) => x.updatedAt > t0);
      // both of A's threads wait for ADVANCE: the newest gets the message (activeThreadForBuyer)
      const refused = await db.agentStep.findFirst({ where: { threadId: { in: [a2Adv.id, aAdv.id] }, action: "refused UTR", createdAt: { gt: t0 } } });
      check(refused, `UTR ${UTR_A} sent again → refused`, `${A} has 2 orders at ADVANCE; sends UTR ${UTR_A} already claimed on ${aAdv.orderCode}`);
    }
  } else note("skipped 5 and 6: scenario 1 did not reach ADVANCE");

  section("7 · burst: three buyers at once");
  const burst = [phone(5), phone(6), phone(7)];
  t0 = new Date();
  await Promise.all(burst.map((p, i) => whatsapp(p, `Need ${3 + i} chanderi dupattas by ${20 + i} Feb`)));
  const done = await Promise.all(burst.map((p) => settle(() => latest(p, t0), () => true, WAIT_MS * 2)));
  check(done.every((t) => t && t.status !== "FAILED" && t.orderCode), `burst → ${done.map(describe).join(" · ")}`, `3 webhooks at once from ${burst.join(", ")}`);

  section("8 · pull the plug mid-run, restart");
  let cut: Thread | null = null;
  for (let attempt = 0; attempt < 3 && !cut; attempt++) {
    const K = phone(8 + attempt);
    t0 = new Date();
    await whatsapp(K, "Need 8 cotton sarees by 25 Feb");
    for (let i = 0; i < 400; i++) {
      const t = await latest(K, t0);
      if (t?.status === "RUNNING") {
        await killApi();
        cut = await db.agentThread.findUnique({ where: { id: t.id } });
        break;
      }
      if (t && t.status !== "RUNNING") break; // finished before we could cut it
      await sleep(10);
    }
    if (!cut) await settle(() => latest(K, t0));
  }
  if (!cut) note("could not catch a run mid-way (runs finished too fast): kill test skipped");
  else {
    await startApi();
    ok(`API killed with ${cut.buyerPhone}'s thread RUNNING${cut.orderCode ? ` (order ${cut.orderCode} already made)` : " (no order yet)"}, restarted`);
    // the dead instance's lease runs out, then a sweep (ours, or any other API on this database) picks the order up
    const after = await settle(byId(cut.id), () => true, LEASE_MS * 5 + (USE_AI ? WAIT_MS : 10_000));
    check(after && after.status !== "RUNNING" && after.status !== "FAILED" && after.orderCode, `after restart the cut order was picked up again → ${describe(after)}`,
      `kill -9 the API while ${cut.buyerPhone}'s thread is RUNNING, restart: expect the stored message replayed on the same thread`);
    const orders = await db.agentThread.count({ where: { buyerPhone: cut.buyerPhone, orderCode: { not: null } } });
    check(orders === 1, `one order for the cut message, not two (${orders})`, `as above: the replay must reuse the cut thread`);
    t0 = new Date();
    await whatsapp(cut.buyerPhone!, "Hello? any update on my sarees?");
    const next = await settle(() => db.agentThread.findFirst({ where: { buyerPhone: cut!.buyerPhone, updatedAt: { gt: t0 } }, orderBy: { updatedAt: "desc" } }), () => true, 20_000);
    const cutNow = await db.agentThread.findUnique({ where: { id: cut.id } });
    check(next && next.status !== "FAILED" && cutNow?.status !== "RUNNING",
      `buyer writes again → ${next?.id === cut.id ? "same" : next ? "new" : "no"} thread ${describe(next)}; cut thread ${describe(cutNow)}`,
      `after the kill above, ${cut.buyerPhone} sends "Hello? any update on my sarees?"`);
  }

  section("9 · pull the plug with messages still queued");
  await login();
  const queued = [phone(11), phone(12), phone(13)];
  t0 = new Date();
  await Promise.all(queued.map((p, i) => whatsapp(p, `Need ${5 + i} cotton sarees by ${10 + i} Mar`)));
  await killApi();
  await startApi();
  await login();
  const got = await Promise.all(queued.map((p) => settle(() => latest(p, t0), (t) => !!t.orderCode, LEASE_MS * 5 + WAIT_MS)));
  const handled = got.filter((t) => t && t.status !== "FAILED" && t.orderCode).length;
  check(handled === 3, `kill right after 3 webhooks were answered 200 → ${handled}/3 handled after restart (${got.map(describe).join(" · ")})`,
    `POST 3 buyer webhooks (each answered 200 at once), kill -9 the API immediately, restart`);
  const inbox = await db.inboundMessage.findMany({ where: { fromPhone: { in: queued }, receivedAt: { gte: t0 } }, select: { status: true } });
  check(inbox.length === 3 && inbox.every((m) => m.status === "DONE"), `their stored messages: ${inbox.map((m) => m.status).join(", ") || "none"}`, "as above");

  section("9b · WhatsApp sends the same message twice");
  const R = phone(14);
  const wamid = `wamid.SOAK${RUN}`;
  t0 = new Date();
  await Promise.all([whatsapp(R, "Need 7 chanderi dupattas by 12 Mar", wamid), whatsapp(R, "Need 7 chanderi dupattas by 12 Mar", wamid)]);
  await whatsapp(R, "Need 7 chanderi dupattas by 12 Mar", wamid);
  await settle(() => latest(R, t0));
  const copies = await db.inboundMessage.count({ where: { providerId: wamid } });
  const rThreads = await db.agentThread.count({ where: { buyerPhone: R, createdAt: { gt: t0 } } });
  check(copies === 1 && rThreads === 1, `3 deliveries of ${wamid} → ${copies} stored, ${rThreads} order thread(s)`, `POST the same webhook (same message id) 3 times, 2 at once`);

  section("11 · the owner's Accept was saved but its event was lost");
  const O = phone(15);
  const o = await newOrder(O, "Need 5 chanderi dupattas by 18 Mar", "order for the lost Accept");
  if (o?.waitingFor === "OWNER_DECISION" && o.orderCode) {
    // what a crash between the app saving Accept and the agents hearing of it leaves: order CONFIRMED, graph still asking
    await db.$executeRaw`UPDATE "Order" SET status = 'CONFIRMED', "updatedAt" = now() - interval '10 minutes' WHERE code = ${o.orderCode}`;
    const caught = await settle(byId(o.id), (x) => x.waitingFor !== "OWNER_DECISION", LEASE_MS * 5 + WAIT_MS);
    check(caught?.waitingFor === "ADVANCE", `a sweep caught up with the Accept → ${describe(caught)}`,
      `${o.orderCode} WAITING/OWNER_DECISION, set the order CONFIRMED 10 min ago in the DB (no event): expect the agents to move on to ADVANCE`);

    section("12 · advance asked 3 days ago, not paid → one reminder");
    if (caught?.waitingFor === "ADVANCE") {
      await db.$executeRaw`UPDATE "Order" SET "advanceRequestedAt" = now() - interval '3 days' WHERE code = ${o.orderCode}`;
      const end = Date.now() + LEASE_MS * 5 + WAIT_MS;
      while (Date.now() < end && !(await db.agentStep.findFirst({ where: { threadId: o.id, action: "reminded advance" } }))) await sleep(500);
      await sleep(LEASE_MS * 2); // a few more sweeps: none may remind again
      const reminders = await db.agentStep.count({ where: { threadId: o.id, action: "reminded advance" } });
      const told = await db.agentStep.findFirst({ where: { threadId: o.id, action: "whatsapp → buyer", detail: { contains: "gentle reminder" } } });
      check(reminders === 1 && told, `${reminders} reminder sent${told ? ", with the UPI link" : ""}`,
        `${o.orderCode} at ADVANCE, advanceRequestedAt set 3 days back: expect exactly one "reminded advance" step and one WhatsApp`);
      const still = await db.agentThread.findUnique({ where: { id: o.id } });
      check(still?.status === "WAITING" && still.waitingFor === "ADVANCE", `the order still waits for its advance (${describe(still)})`, "as above");
    }
  } else note("skipped 11 and 12: the order did not reach the owner's decision");

  section("13 · handled buyer messages older than 90 days are removed");
  const old = await db.inboundMessage.create({
    data: { fromPhone: phone(16), text: "old soak message", status: "DONE", receivedAt: new Date(Date.now() - 100 * 86_400_000), handledAt: new Date(Date.now() - 100 * 86_400_000) },
  });
  const fresh = await db.inboundMessage.create({ data: { fromPhone: phone(16), text: "recent soak message", status: "DONE", handledAt: new Date() } });
  const purgeEnd = Date.now() + LEASE_MS * 3;
  while (Date.now() < purgeEnd && (await db.inboundMessage.findUnique({ where: { id: old.id } }))) await sleep(500);
  const kept = await db.inboundMessage.findUnique({ where: { id: fresh.id } });
  check(!(await db.inboundMessage.findUnique({ where: { id: old.id } })) && kept, "a 100-day-old message was purged, a new one kept",
    "insert a DONE InboundMessage received 100 days ago: expect the next sweep to delete it");

  section("14 · a price between the two options: never offered below the buyer's own price");
  const H = phone(17);
  t0 = new Date();
  await whatsapp(H, "Need 400 cotton sarees by 30 Jan, best price 3000 per piece");
  let h = await settle(() => latest(H, t0));
  const priced = h ? await db.agentStep.findFirst({ where: { threadId: h.id, action: "priced options" } }) : null;
  const laterAsk = Number(/OWN_LATER: [^·]*ask ₹(\d+)/.exec(priced?.detail ?? "")?.[1] ?? NaN);
  if (h?.waitingFor === "NEGOTIATION" && laterAsk > 0) {
    // above what the later option asks, below what the on-time option would come down to: the old code offered OWN_LATER under it
    const p = laterAsk + 100;
    t0 = new Date();
    await whatsapp(H, `Can you do ${p}? need all by 30 Jan`);
    h = await settle(byId(h.id), (x) => x.updatedAt > t0);
    const c = h ? await stepSince(h.id, "countered", t0) : null;
    const offers = offersIn(c?.detail ?? "");
    const said = h?.orderCode ? await db.message.findFirst({ where: { order: { code: h.orderCode }, sender: "SUTRA", createdAt: { gt: t0 } }, orderBy: { createdAt: "desc" } }) : null;
    check(c && offers.size > 0 && [...offers.values()].every((v) => v >= p) && offers.get("OWN_LATER") === p && said?.textEn?.includes("works only with the later delivery"),
      `buyer ₹${p} → ${[...offers].map(([k, v]) => `${k} ₹${v}`).join(" / ") || c?.detail || "no counter"}, later option at the buyer's price`,
      `${H}: 400 cotton sarees by 30 Jan at ₹3000, then "Can you do ${p}? need all by 30 Jan" (OWN_LATER ask ₹${laterAsk})`);
  } else note(`skipped 14: no two-option haggle (${describe(h)}${priced ? "" : ", no priced options"})`);

  section("10 · the live demo was not touched");
  for (const d of demo) {
    const now = await db.agentThread.findUnique({ where: { id: d.id } });
    if (now && (now.status !== "WAITING" || now.waitingFor !== d.waitingFor || now.updatedAt.getTime() !== d.updatedAt.getTime())) {
      bad(`non-soak thread ${d.orderCode ?? d.id} changed during the soak (${d.waitingFor} → ${describe(now)})`, "may be another session working at the same time: check its steps");
    }
  }
  ok(`${demo.length} waiting non-soak thread(s) checked (${demo.map((d) => d.orderCode).filter(Boolean).join(", ") || "none"})`);
}

// ------------------------------------------------------------------ invariants over everything the soak made

async function soakData() {
  const threads = await db.agentThread.findMany({ where: { buyerPhone: { startsWith: PREFIX } } });
  const buyers = await db.buyer.findMany({ where: { phone: { startsWith: PREFIX } }, select: { id: true } });
  const codes = threads.map((t) => t.orderCode).filter((c): c is string => !!c);
  const mains = await db.order.findMany({
    where: { OR: [{ code: { in: codes } }, { buyerId: { in: buyers.map((b) => b.id) } }] },
    select: { id: true, code: true, qty: true, status: true, parentCode: true, advanceRef: true, dispatchedAt: true },
  });
  const groups = [...new Set(mains.map((o) => o.parentCode).filter((p): p is string => !!p && mains.some((m) => p === `DEAL-${m.code}`)))];
  const children = await db.order.findMany({
    where: { parentCode: { in: groups }, id: { notIn: mains.map((m) => m.id) } },
    select: { id: true, code: true, qty: true, status: true, parentCode: true, advanceRef: true, dispatchedAt: true },
  });
  return { threads, buyers, mains, children, groups };
}

async function invariants() {
  section("invariants");
  const { threads, mains, children } = await soakData();
  const stuck = await db.inboundMessage.groupBy({ by: ["status"], where: { fromPhone: { startsWith: PREFIX } }, _count: true });
  check(stuck.every((g) => g.status === "DONE"), `every stored buyer message handled (${stuck.map((g) => `${g.status} ${g._count}`).join(", ")})`,
    "InboundMessage rows of soak phones still QUEUED or FAILED: see the API log");
  const failed = threads.filter((t) => t.status === "FAILED");
  check(failed.length === 0, `no FAILED threads (${threads.length} soak threads)`, `FAILED: ${failed.map((t) => `${t.buyerPhone} ${t.id}`).join(", ")}; see ${LOG}`);
  const running = threads.filter((t) => t.status === "RUNNING");
  check(running.length === 0, "no thread stuck RUNNING", `RUNNING: ${running.map((t) => `${t.buyerPhone} ${describe(t)}`).join(", ")}`);
  const orphans = mains.filter((o) => !threads.some((t) => t.orderCode === o.code));
  check(orphans.length === 0, `every soak order has its thread (${mains.length} orders)`, `orders with no thread: ${orphans.map((o) => o.code).join(", ")}`);
  const refs = mains.concat(children).filter((o) => o.advanceRef);
  const dup = refs.filter((o) => refs.filter((p) => p.advanceRef === o.advanceRef).length > 1);
  check(dup.length === 0, "each UTR is the advance of at most one order", `UTR on several orders: ${dup.map((o) => `${o.code}=${o.advanceRef}`).join(", ")}`);
  const said = await db.message.groupBy({ by: ["orderId"], where: { orderId: { in: mains.map((o) => o.id) }, sender: "SUTRA" }, _count: true });
  const silent = mains.filter((o) => !said.some((s) => s.orderId === o.id));
  check(silent.length === 0, "every soak order has a Sutra message in its chat", `no SUTRA message on ${silent.map((o) => o.code).join(", ")}`);
  const haggles = await db.agentStep.findMany({ where: { threadId: { in: threads.map((t) => t.id) }, action: { in: ["offered deal", "countered"] } } });
  const under = haggles.filter((x) => [...offersIn(x.detail).values()].some((v) => v < buyerIn(x.detail)));
  check(under.length === 0, `no offer or counter below the buyer's own price (${haggles.length} checked)`, `undercut: ${under.map((x) => x.detail).join(" | ")}`);
  for (const m of mains.filter((o) => o.parentCode === `DEAL-${o.code}`)) {
    const kids = children.filter((c) => c.parentCode === m.parentCode);
    const shared = kids.reduce((n, c) => n + c.qty, 0);
    check(shared <= m.qty, `${m.code}: partners ${shared} of ${m.qty} pcs (${kids.length} partner orders)`,
      `deal ${m.code}: partner qty ${kids.map((c) => `${c.code}=${c.qty}`).join(", ")} vs main ${m.qty}`);
    if (shared === m.qty) note(`${m.code}: partners weave all ${m.qty} pcs (own looms make none by the date)`);
  }
}

// ------------------------------------------------------------------ clean up

async function cleanup() {
  section("clean up");
  const { threads, buyers, mains, children, groups } = await soakData();
  const orders = mains.concat(children);
  const invoices = await db.invoice.findMany({ where: { orderId: { in: orders.map((o) => o.id) } }, select: { id: true, kind: true, orderId: true } });
  const final = new Set(invoices.filter((i) => i.kind !== "PROFORMA").map((i) => i.orderId));
  const keep = orders.filter((o) => final.has(o.id) || o.dispatchedAt);
  for (const o of keep) note(`kept ${o.code}: it has a tax invoice or was dispatched (the soak never does that: look at it)`);
  const gone = orders.filter((o) => !keep.includes(o));
  const codes = gone.map((o) => o.code);
  const utrs = [UTR_A, UTR_B];
  const alertWhere = {
    OR: [
      { route: { in: codes.map((c) => `/order/${c}`) } },
      ...codes.map((c) => ({ title: { contains: c } })),
      ...utrs.map((u) => ({ title: { contains: u } })),
    ],
  };
  const threadIds = threads.filter((t) => !t.orderCode || codes.includes(t.orderCode)).map((t) => t.id);
  const counts = await db.$transaction(async (tx) => {
    const alerts = codes.length ? await tx.alert.deleteMany({ where: alertWhere }) : { count: 0 };
    const messages = await tx.message.deleteMany({ where: { orderId: { in: gone.map((o) => o.id) } } });
    const proformas = await tx.invoice.deleteMany({ where: { orderId: { in: gone.map((o) => o.id) }, kind: "PROFORMA" } });
    const ord = await tx.order.deleteMany({ where: { id: { in: gone.map((o) => o.id) } } });
    const pos = await tx.supplierOrder.deleteMany({ where: { id: { in: [...supplierOrderIds] } } });
    const th = await tx.agentThread.deleteMany({ where: { id: { in: threadIds } } }); // steps cascade
    await tx.agentLease.deleteMany({ where: { threadId: { in: threadIds } } });
    if (!keep.length) await tx.inboundMessage.deleteMany({ where: { fromPhone: { startsWith: PREFIX } } });
    const by = keep.length ? { count: 0 } : await tx.buyer.deleteMany({ where: { id: { in: buyers.map((b) => b.id) } } });
    return { alerts: alerts.count, messages: messages.count, proformas: proformas.count, orders: ord.count, supplierOrders: pos.count, threads: th.count, buyers: by.count };
  });
  const cp = await db.$queryRaw<{ exists: boolean }[]>`SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'langgraph') AS exists`;
  let checkpoints = 0;
  if (cp[0]?.exists && threadIds.length) {
    for (const table of ["checkpoint_writes", "checkpoint_blobs", "checkpoints"]) {
      checkpoints += await db.$executeRawUnsafe(`DELETE FROM langgraph.${table} WHERE thread_id = ANY($1::text[])`, threadIds);
    }
  }
  if (CLEAN_ONLY && codes.length) note("--clean cannot tell which purchase orders an earlier soak caused: none removed");
  console.log(`  ${C.d}removed ${counts.orders} orders (${children.filter((c) => codes.includes(c.code)).length} partner, groups ${groups.join(", ") || "none"}), ` +
    `${counts.threads} threads + steps, ${checkpoints} checkpoint rows, ${counts.alerts} alerts, ${counts.messages} messages, ` +
    `${counts.proformas} proformas, ${counts.supplierOrders} purchase orders, ${counts.buyers} buyers${C.x}`);
}

// ------------------------------------------------------------------ main

async function main() {
  if (PORT === 4000) throw new Error("the soak runs its own API: pick a port other than the dev server's 4000");
  console.log(`\n  ${C.b}Sutra agents · soak and chaos${C.x}  ${C.d}own API on :${PORT} · brain ${USE_AI ? "AI chain" : "rules only"} · API log ${LOG}${C.x}`);
  if (CLEAN_ONLY) return cleanup();
  if (await healthy()) throw new Error(`something already answers on :${PORT}: stop it or pass --port`);
  await cleanup(); // leftovers of an earlier, interrupted run
  await startApi();
  ok(`soak API up on :${PORT}`);
  await login();
  ok("owner logged in (Rohit)");
  // Accept → purchase order → the owner's low-stock alerts are marked read: put them back as they were afterwards
  const lowStock = await db.alert.findMany({ where: { kind: "LOW_STOCK", read: false }, select: { id: true } });
  try {
    await scenarios();
  } catch (err) {
    bad(`soak stopped: ${(err as Error).message}`, `see ${LOG}`);
  } finally {
    const back = await db.alert.updateMany({ where: { id: { in: lowStock.map((a) => a.id) }, read: true }, data: { read: false } });
    if (back.count) note(`${back.count} low-stock alert(s) a purchase order had marked read were put back to unread`);
  }
  // let queued work finish, then stop: nothing may still be running when we look
  await settle(async () => (await db.agentThread.findFirst({ where: { buyerPhone: { startsWith: PREFIX }, status: "RUNNING" } })) ? null : ({ status: "DONE" } as Thread), () => true, 20_000);
  await killApi();
  await invariants();
  if (KEEP) note("--keep: soak data left in place; remove it with npm run agents:soak -- --clean");
  else await cleanup();
}

main()
  .catch((err) => bad(`soak crashed: ${(err as Error).message}`, `see ${LOG}`))
  .finally(async () => {
    await killApi().catch(() => undefined);
    await db.$disconnect();
    const verdict = failures.length ? `${C.r}${C.b}FAIL${C.x}` : `${C.g}${C.b}PASS${C.x}`;
    console.log(`\n  ${verdict}  ${passed} passed · ${failures.length} failed${notes.length ? ` · ${notes.length} notes` : ""}\n`);
    for (const f of failures) console.log(`  ${C.r}✘${C.x} ${f.what}\n    ${C.d}${f.repro}${C.x}`);
    if (failures.length) process.exitCode = 1;
  });

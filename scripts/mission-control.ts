// Mission Control: a big-screen, live view of the order agents for demos and judges.
//   npm run mission                                → http://localhost:4300
//   npm run mission -- --save SUT-1239             → keeps that order's story in mission-control/replays/, so it can be
//                                                    replayed on stage even after `demo:prep` clears the agent log
// Read-only over the database (AgentStep, AgentThread, Order, Message). The only write path is the buyer box,
// which posts to the API's WhatsApp webhook exactly like `npm run buyer` (scripts/buyer-says.ts).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";

const PORT = Number(process.env.MISSION_PORT ?? 4300);
const HOST = process.env.MISSION_HOST ?? "127.0.0.1";
const API = process.env.SUTRA_API ?? `http://localhost:${process.env.PORT ?? 4000}`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "mission-control");
const PAGE = join(ROOT, "index.html");
const REPLAYS = join(ROOT, "replays");
const FONT_TYPES: Record<string, string> = { woff2: "font/woff2", css: "text/css; charset=utf-8", txt: "text/plain; charset=utf-8" };
const db = new PrismaClient();
// The soak test (another API on :4100) uses buyer phones +91960000xxxx on the same DB: keep that noise off the board.
const SOAK = /^\+?91960000\d{4}$/;
const isSoak = (phone?: string | null) => !!phone && SOAK.test(phone.replace(/\s/g, ""));

type Json = Record<string, unknown>;

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<Json> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error("too large");
  }
  return raw ? (JSON.parse(raw) as Json) : {};
}

const stepRow = (s: { id: string; agent: string; action: string; detail: string; brain: string | null; createdAt: Date; thread: { orderCode: string | null } }) => ({
  id: s.id, agent: s.agent, action: s.action, detail: s.detail, brain: s.brain, at: s.createdAt.toISOString(), order: s.thread.orderCode,
});

const messageRow = (m: { id: string; sender: string; text: string; textHi: string | null; textEn: string | null; createdAt: Date; order: { code: string } | null }) => ({
  id: m.id, sender: m.sender, text: m.text, hi: m.textHi, en: m.textEn, at: m.createdAt.toISOString(), order: m.order?.code ?? null,
});

const alertRow = (a: { id: string; kind: string; title: string; titleHi: string; body: string; bodyHi: string; route: string | null; createdAt: Date }) => ({
  id: a.id, kind: a.kind, title: a.title, titleHi: a.titleHi, body: a.body, bodyHi: a.bodyHi, order: a.route?.match(/^\/order\/(.+)$/)?.[1] ?? null, at: a.createdAt.toISOString(),
});

async function orderCard(code: string) {
  const o = await db.order.findUnique({
    where: { code },
    include: { product: { select: { name: true, nameHi: true } }, buyer: { select: { business: true, city: true, phone: true } }, producer: { select: { businessName: true, machines: true } } },
  });
  if (!o) return null;
  const partners = o.parentCode
    ? await db.order.findMany({ where: { parentCode: o.parentCode, NOT: { code } }, select: { code: true, qty: true, status: true, producer: { select: { businessName: true } } } })
    : [];
  return {
    code: o.code, status: o.status, qty: o.qty, rate: Number(o.rate), wantedBy: o.wantedBy?.toISOString() ?? null,
    product: o.product.name, productHi: o.product.nameHi, buyer: o.buyer?.business ?? null, buyerCity: o.buyer?.city ?? null,
    maker: o.producer.businessName, looms: o.producer.machines, advance: o.advanceAmount ? Number(o.advanceAmount) : null,
    advanceStatus: o.advanceStatus, dispatchedAt: o.dispatchedAt?.toISOString() ?? null, deliveredAt: o.deliveredAt?.toISOString() ?? null,
    transporter: o.transporter, lr: o.lrNumber, parentCode: o.parentCode,
    partners: partners.map((p) => ({ code: p.code, qty: p.qty, status: p.status, maker: p.producer.businessName })),
  };
}

async function threads() {
  const rows = await db.agentThread.findMany({ orderBy: { updatedAt: "desc" }, take: 30, include: { _count: { select: { steps: true } } } });
  return rows
    .filter((t) => t.orderCode && !isSoak(t.buyerPhone))
    .map((t) => ({ order: t.orderCode, status: t.status, waitingFor: t.waitingFor, steps: t._count.steps, updatedAt: t.updatedAt.toISOString() }));
}

async function orderStory(code: string) {
  const thread = await db.agentThread.findUnique({ where: { orderCode: code } });
  const steps = thread
    ? await db.agentStep.findMany({ where: { threadId: thread.id }, orderBy: { createdAt: "asc" }, include: { thread: { select: { orderCode: true } } } })
    : [];
  const messages = await db.message.findMany({ where: { order: { code } }, orderBy: { createdAt: "asc" }, include: { order: { select: { code: true } } } });
  const alerts = await db.alert.findMany({ where: { route: `/order/${code}` }, orderBy: { createdAt: "asc" }, take: 50 });
  return { order: await orderCard(code), alerts: alerts.map(alertRow), thread: thread && { status: thread.status, waitingFor: thread.waitingFor }, steps: steps.map(stepRow), messages: messages.map(messageRow) };
}

async function health() {
  try {
    const r = await fetch(`${API}/health`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return { ok: false };
    const h = (await r.json()) as Json; // pass on only what the page needs
    return { ok: h.ok === true, ai: typeof h.ai === "string" ? h.ai : null };
  } catch {
    return { ok: false };
  }
}

// --- saved replays: an order's story as a file, independent of the database --------------------------------
async function savedReplays() {
  const files = await readdir(REPLAYS).catch(() => [] as string[]);
  const out: { name: string; title: string }[] = [];
  for (const f of files.filter((x) => /^[A-Za-z0-9-]+\.json$/.test(x)).sort()) {
    try {
      const story = JSON.parse(await readFile(join(REPLAYS, f), "utf8")) as { order?: { code: string; qty: number; product: string } };
      out.push({ name: f.slice(0, -5), title: story.order ? `${story.order.qty} × ${story.order.product}` : f });
    } catch { /* a broken file is skipped, never fatal on stage */ }
  }
  return out;
}

const saveAt = process.argv.indexOf("--save");
if (saveAt >= 0) {
  const code = process.argv[saveAt + 1] ?? "";
  const story = /^[A-Za-z0-9-]+$/.test(code) ? await orderStory(code) : null;
  if (!story?.order || story.steps.length === 0) {
    console.error(`No agent story for "${code}". Pick an order that the agents ran (see the tabs on Mission Control).`);
    process.exit(1);
  }
  await mkdir(REPLAYS, { recursive: true });
  await writeFile(join(REPLAYS, `${code}.json`), JSON.stringify({ savedAt: new Date().toISOString(), ...story }, null, 1));
  console.log(`✔ Saved ${code} (${story.steps.length} steps, ${story.messages.length} messages) → mission-control/replays/${code}.json`);
  await db.$disconnect();
  process.exit(0);
}

// --- live stream: one poller, many browsers -----------------------------------------------------------------
const clients = new Set<ServerResponse>();
let stepCursor = new Date();
let msgCursor = new Date();
let alertCursor = new Date();
let threadSig = "";

async function poll() {
  if (clients.size === 0) return;
  const steps = await db.agentStep.findMany({ where: { createdAt: { gt: stepCursor } }, orderBy: { createdAt: "asc" }, take: 200, include: { thread: { select: { orderCode: true, buyerPhone: true } } } });
  if (steps.length) stepCursor = steps[steps.length - 1]!.createdAt;
  const messages = await db.message.findMany({ where: { createdAt: { gt: msgCursor }, orderId: { not: null } }, orderBy: { createdAt: "asc" }, take: 200, include: { order: { select: { code: true, buyer: { select: { phone: true } } } } } });
  if (messages.length) msgCursor = messages[messages.length - 1]!.createdAt;
  const alerts = await db.alert.findMany({ where: { createdAt: { gt: alertCursor }, route: { startsWith: "/order/" } }, orderBy: { createdAt: "asc" }, take: 100 });
  if (alerts.length) alertCursor = alerts[alerts.length - 1]!.createdAt;
  const live = steps.filter((s) => !isSoak(s.thread.buyerPhone));
  const events: Json[] = [
    ...live.map((s) => ({ type: "step", ...stepRow(s) })),
    ...messages.filter((m) => !isSoak(m.order?.buyer?.phone)).map((m) => ({ type: "message", ...messageRow(m) })),
    ...alerts.map((a) => ({ type: "alert", ...alertRow(a) })), // the page shows only the focused order's
  ];
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const ts = await threads();
  const sig = JSON.stringify(ts.map((t) => [t.order, t.status, t.waitingFor, t.steps]));
  if (sig !== threadSig) {
    threadSig = sig;
    events.push({ type: "threads", threads: ts });
  }
  for (const code of new Set(live.map((s) => s.thread.orderCode).filter(Boolean) as string[])) {
    events.push({ type: "order", order: await orderCard(code) });
  }
  for (const e of events) broadcast(e);
}

function broadcast(e: Json) {
  const line = `data: ${JSON.stringify(e)}\n\n`;
  for (const c of clients) c.write(line);
}

let polling = false;
setInterval(() => {
  if (polling) return;
  polling = true;
  poll().catch((err) => console.error("poll:", (err as Error).message)).finally(() => (polling = false));
}, 1000);
setInterval(async () => broadcast({ type: "health", health: await health() }), 5000);
setInterval(() => { for (const c of clients) c.write(": ping\n\n"); }, 15000);

// --- routes -------------------------------------------------------------------------------------------------
const DEMO_BUYERS = [
  { phone: "+919700000001", name: "Kaveri Boutique" },
  { phone: "+919700000002", name: "Neel Textiles" },
  { phone: "+919700000003", name: "Saanjh Studio" },
];

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(await readFile(PAGE));
    }
    // vendored fonts (no network needed at the venue); plain file names only, so no path can leave the folder
    const font = url.pathname.match(/^\/fonts\/([A-Za-z0-9-]+)\.(woff2|css|txt)$/);
    if (req.method === "GET" && font) {
      const body = await readFile(join(ROOT, "fonts", `${font[1]}.${font[2]}`)).catch(() => null);
      if (!body) return send(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": FONT_TYPES[font[2]!]!, "cache-control": "public, max-age=86400" });
      return res.end(body);
    }
    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      const ts = await threads();
      const focus = url.searchParams.get("order") ?? ts.find((t) => t.status !== "DONE")?.order ?? ts[0]?.order ?? null;
      const buyers = await db.buyer.findMany({ where: { phone: { in: DEMO_BUYERS.map((b) => b.phone) } }, select: { phone: true, business: true } });
      return send(res, 200, {
        threads: ts, focus, story: focus ? await orderStory(focus) : null, health: await health(), replays: await savedReplays(),
        buyers: DEMO_BUYERS.map((b) => ({ phone: b.phone, name: buyers.find((x) => x.phone === b.phone)?.business ?? b.name })),
      });
    }
    const saved = url.pathname.match(/^\/api\/replays\/([A-Za-z0-9-]+)$/);
    if (req.method === "GET" && saved) {
      const body = await readFile(join(REPLAYS, `${saved[1]}.json`), "utf8").catch(() => null);
      return body ? send(res, 200, JSON.parse(body)) : send(res, 404, { error: "no such replay" });
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/order/")) {
      const code = decodeURIComponent(url.pathname.slice("/api/order/".length));
      return send(res, 200, await orderStory(code));
    }
    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(": hello\n\n");
      if (clients.size === 0) { stepCursor = new Date(); msgCursor = new Date(); alertCursor = new Date(); }
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/buyer") {
      const body = await readBody(req);
      const text = String(body.text ?? "").trim().slice(0, 600);
      const from = String(body.from ?? DEMO_BUYERS[0]!.phone).replace(/[^\d+]/g, "");
      if (!text) return send(res, 400, { error: "empty message" });
      const payload = { entry: [{ changes: [{ value: { messages: [{ from: from.replace(/^\+/, ""), type: "text", text: { body: text } }] } }] }] };
      const r = await fetch(`${API}/api/v1/webhooks/whatsapp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      return send(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: `API said ${r.status}` });
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: (err as Error).message });
  }
}).listen(PORT, HOST, () => {
  console.log(`\n  🧵 Sutra Mission Control → http://localhost:${PORT}   (API ${API})\n`);
});

process.on("SIGINT", async () => {
  await db.$disconnect();
  process.exit(0);
});

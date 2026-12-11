// Before the AG1/AG2 demo: make Rohit's live data the medium unit of the story, remove what the last deal demo left
// and give the agents a clean log. Keeps every account and seed record; only fixes what the demo shows.   npm run demo:prep
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const rohit = await db.producer.findUniqueOrThrow({ where: { slug: "rohit" } });

await db.producer.update({
  where: { id: rohit.id },
  data: {
    machines: 40,
    story: "Rohit is a third-generation Chanderi weaver who grew his family's workshop into a 40-loom unit. About 45 weavers, finishers and packers work with him, and boutiques and exporters across India buy in bulk.",
  },
});
await db.capacityEvent.updateMany({ where: { producerId: rohit.id, kind: "FESTIVAL" }, data: { machinesOff: 40 } });

// a product name was garbled by an edit in the app; put the catalog name back
for (const p of await db.product.findMany({ where: { producerId: rohit.id, category: "Pure Silk Saree" } })) {
  const fixed = p.name.replace(/^Pure Silk .*?Saree/, "Pure Silk Chanderi Saree");
  if (fixed !== p.name) await db.product.update({ where: { id: p.id }, data: { name: fixed } });
}

// AG2 deal demo leftovers, so it can run again. Removed only when nothing was dispatched or invoiced yet
// (no tax invoice → no khata entry; no dispatch → no stock movement). Seed orders never have DEAL- or an agent thread.
// Runs before the agent log is cleared: the threads say which orders came from a WhatsApp buyer.
// --reset-demo-orders also clears agent-made orders already CONFIRMED / IN_PRODUCTION (they hold looms and push every
// next run's dates out), and the e2e buyers' noisy order/payment alerts. Pieces already made stay in stock.
const RESET = process.argv.includes("--reset-demo-orders");
const E2E_BUYERS = ["Neel Textiles", "Saanjh Studio"];
// the UTR prefixes scripts/agents-e2e.ts pays with (advance, balance): their payment alerts are test noise, whoever the buyer
const E2E_UTRS = ["412345", "998877"]; // prefixes: each run adds its own 6 digits
const threadCodes = (await db.agentThread.findMany({ where: { orderCode: { not: null } }, select: { orderCode: true } }))
  .map((t) => t.orderCode as string);
const leftovers = await db.order.findMany({
  where: { OR: [{ parentCode: { startsWith: "DEAL-" } }, { producerId: rohit.id, code: { in: threadCodes } }] },
  select: {
    id: true, code: true, status: true, parentCode: true, dispatchedAt: true,
    producerId: true, producer: { select: { slug: true, businessName: true } }, invoices: { select: { kind: true } },
  },
  orderBy: { code: "asc" },
});
type Leftover = (typeof leftovers)[number];
const finalDoc = (o: Leftover) => o.invoices.some((i) => i.kind !== "PROFORMA");
const isDeal = (o: Leftover) => !!o.parentCode?.startsWith("DEAL-");
const started = RESET ? ["CONFIRMED", "IN_PRODUCTION"] : [];
const removable = (o: Leftover) => !finalDoc(o) && !o.dispatchedAt && (isDeal(o)
  ? ["QUOTED", "CONFIRMED", "DECLINED", ...started].includes(o.status) // a CONFIRMED one would hold looms in the next plan
  : ["QUOTED", "DECLINED", ...started].includes(o.status)); // a WhatsApp buyer's order the agents left mid-way
const isMain = (o: Leftover) => o.parentCode === `DEAL-${o.code}`;
// a deal whose main order stays (in production, shipped, invoiced) keeps its partner orders: its plan names them
const held = new Map(leftovers.filter((o) => isMain(o) && !removable(o)).map((o) => [o.parentCode!, o]));
const gone = leftovers.filter((o) => removable(o) && !(isDeal(o) && !isMain(o) && held.has(o.parentCode!)));
const kept = leftovers.filter((o) => !gone.includes(o) && (isDeal(o) || started.length > 0));

// partner asks nobody answered, for a deal already shipped or turned down (before the app withdrew them itself):
// declined with the same note the app writes, so the partner's New tab stops asking for work nobody needs
const stale = leftovers.filter((o) => isDeal(o) && !isMain(o) && o.status === "QUOTED" &&
  ["DISPATCHED", "DELIVERED", "DECLINED"].includes(held.get(o.parentCode!)?.status ?? ""));
for (const ask of stale) {
  const main = held.get(ask.parentCode!)!;
  const who = main.producer.businessName;
  const sent = main.status !== "DECLINED";
  const en = sent
    ? `Withdrawn: ${who} has already sent order ${main.code} to the buyer, so this part is no longer needed.`
    : `Withdrawn: ${who} turned down order ${main.code}, so this part is no longer needed.`;
  const hi = sent
    ? `वापस लिया: ${who} ने ऑर्डर ${main.code} ख़रीदार को भेज दिया, यह हिस्सा अब नहीं चाहिए।`
    : `वापस लिया: ${who} ने ऑर्डर ${main.code} नहीं लिया, यह हिस्सा अब नहीं चाहिए।`;
  await db.$transaction([
    db.order.update({ where: { id: ask.id }, data: { status: "DECLINED" } }),
    db.message.create({ data: { producerId: ask.producerId, orderId: ask.id, sender: "SUTRA", text: hi, textHi: hi, textEn: en } }),
  ]);
}
if (stale.length) console.log(`✔ ${stale.length} open partner ask(s) withdrawn: ${stale.map((o) => `${o.code} (${o.producer.slug}, for ${o.parentCode!.slice(5)})`).join(", ")}`);

// e2e buyers' order/payment alerts ("Neel Textiles paid for KH/…", "Advance ₹… paid for SUT-…"): by name or by route
const e2eCodes = RESET
  ? (await db.order.findMany({
      where: { producerId: rohit.id, buyer: { OR: E2E_BUYERS.flatMap((n) => [{ name: { contains: n } }, { business: { contains: n } }]) } },
      select: { code: true },
    })).map((o) => `/order/${o.code}`)
  : [];
const noisyAlerts = RESET
  ? [{
      producerId: rohit.id, kind: { in: ["ORDER" as const, "PAYMENT" as const] },
      OR: [
        ...E2E_BUYERS.flatMap((n) => [{ title: { contains: n } }, { body: { contains: n } }]),
        { route: { in: e2eCodes } },
      ],
    }, {
      producerId: rohit.id, kind: "PAYMENT" as const,
      OR: E2E_UTRS.flatMap((u) => [{ title: { contains: u } }, { body: { contains: u } }]),
    }]
  : [];

if (gone.length || RESET) {
  const ids = gone.map((o) => o.id);
  const [alerts, messages, invoices, orders] = await db.$transaction([
    db.alert.deleteMany({ where: { OR: [{ route: { in: gone.map((o) => `/order/${o.code}`) } }, ...noisyAlerts] } }),
    db.message.deleteMany({ where: { orderId: { in: ids } } }),
    db.invoice.deleteMany({ where: { orderId: { in: ids }, kind: "PROFORMA" } }),
    db.order.deleteMany({ where: { id: { in: ids } } }), // advance (amount, status, UTR) lives on the order row
  ]);
  console.log(`✔ Deal demo reset${RESET ? " (--reset-demo-orders)" : ""}: ${orders.count} orders · ${messages.count} messages · ` +
    `${invoices.count} proformas · ${alerts.count} alerts removed`);
  for (const o of gone) console.log(`  − ${o.code}  ${o.producer.slug.padEnd(10)} ${o.status.padEnd(13)} ${o.parentCode ?? "(agent thread)"}`);
} else console.log("✔ Deal demo: nothing to remove  (add --reset-demo-orders to also clear agent orders in production)");
for (const o of kept) {
  const main = isDeal(o) && !isMain(o) ? held.get(o.parentCode!) : undefined;
  const why = finalDoc(o) ? "invoiced" : o.dispatchedAt ? "dispatched" : main ? `partner of ${main.code}, which stays` : "in production";
  console.log(`  ! kept ${o.code} (${o.producer.slug}, ${o.status}): ${why}`);
}

// a clean agent log: journal, threads and LangGraph's checkpoints
await db.agentStep.deleteMany({});
await db.agentThread.deleteMany({});
await db.agentLease.deleteMany({});
await db.inboundMessage.deleteMany({}); // buyers' stored WhatsApps: every one belongs to a thread cleared above
await db.$executeRawUnsafe(`DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'langgraph') THEN
    TRUNCATE langgraph.checkpoints, langgraph.checkpoint_writes, langgraph.checkpoint_blobs;
  END IF; END $$;`);

const products = await db.product.findMany({ where: { producerId: rohit.id }, select: { name: true, stock: true } });
console.log(`✔ Kushwaha Handloom: 40 looms · agent log cleared\n  ${products.map((p) => `${p.name} (${p.stock} in stock)`).join("\n  ")}`);
await db.$disconnect();

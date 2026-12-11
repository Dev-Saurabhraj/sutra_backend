// Before the AG1 demo: make Rohit's live data the medium unit of the story and give the agents a clean log.
// Keeps every account and record; only fixes what the demo shows.   npm run demo:prep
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

// a clean agent log: journal, threads and LangGraph's checkpoints
await db.agentStep.deleteMany({});
await db.agentThread.deleteMany({});
await db.$executeRawUnsafe(`DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'langgraph') THEN
    TRUNCATE langgraph.checkpoints, langgraph.checkpoint_writes, langgraph.checkpoint_blobs;
  END IF; END $$;`);

const products = await db.product.findMany({ where: { producerId: rohit.id }, select: { name: true, stock: true } });
console.log(`✔ Kushwaha Handloom: 40 looms · agent log cleared\n  ${products.map((p) => `${p.name} (${p.stock} in stock)`).join("\n  ")}`);
await db.$disconnect();

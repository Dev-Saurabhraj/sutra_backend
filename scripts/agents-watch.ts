// Demo CLI: streams what the order agents are doing, live. `npm run agents:watch` (add `--all` for history).
import { PrismaClient } from "@prisma/client";
import { AgentRepository } from "../src/agents/agent.repository.js";

const COLOURS: Record<string, string> = { ORCHESTRATOR: "35", SALES: "36", PRODUCTION: "33", INVENTORY: "32", FINANCE: "34" };
const ICONS: Record<string, string> = { ORCHESTRATOR: "🧠", SALES: "💬", PRODUCTION: "🏭", INVENTORY: "📦", FINANCE: "💰" };
const paint = (code: string, text: string) => `\x1b[${code}m${text}\x1b[0m`;

const db = new PrismaClient();
const repo = new AgentRepository(db);
let after = process.argv.includes("--all") ? new Date(0) : new Date();

console.log(paint("1", "\n  Sutra agents · live\n") + paint("2", "  Orchestrator · Sales · Production · Inventory · Finance  (Ctrl+C to stop)\n"));

async function tick() {
  for (const s of await repo.stepsAfter(after)) {
    after = s.createdAt;
    const time = s.createdAt.toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" });
    const who = paint(`1;${COLOURS[s.agent] ?? "37"}`, `${ICONS[s.agent] ?? "•"} ${s.agent.padEnd(12)}`);
    const order = paint("2", (s.orderCode ?? "").padEnd(9));
    const brain = s.brain && s.brain !== "rules" ? paint("2;35", `  [${s.brain}]`) : s.brain === "rules" ? paint("2", "  [rules]") : "";
    console.log(`${paint("2", time)}  ${who} ${order} ${paint("1", s.action)}: ${s.detail}${brain}`);
  }
}

setInterval(() => void tick().catch((err) => console.error(err.message)), 600);
process.on("SIGINT", async () => {
  await db.$disconnect();
  process.exit(0);
});

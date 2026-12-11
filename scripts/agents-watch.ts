// Demo CLI: streams what the order agents are doing, live. `npm run agents:watch` (add `--all` for history).
import { PrismaClient } from "@prisma/client";
import { AgentRepository } from "../src/agents/agent.repository.js";

const COLOURS: Record<string, string> = { ORCHESTRATOR: "35", SALES: "36", PRODUCTION: "33", INVENTORY: "32", FINANCE: "34" };
const ICONS: Record<string, string> = { ORCHESTRATOR: "🧠", SALES: "💬", PRODUCTION: "🏭", INVENTORY: "📦", FINANCE: "💰" };
// AG2 deal desk: the haggle should read from the back of the room
const DEAL: Record<string, { icon: string; colour: string }> = {
  "asked cluster": { icon: "🧵", colour: "1;33" },
  "shared work": { icon: "🧵", colour: "1;33" },
  "priced options": { icon: "🏷 ", colour: "1;34" },
  "offered deal": { icon: "🤝", colour: "1;96" },
  "read reply": { icon: "📩", colour: "1;36" },
  "countered": { icon: "↔ ", colour: "1;93" },
  "deal agreed": { icon: "✅", colour: "1;92" },
  "walked away": { icon: "🚪", colour: "1;91" },
};
const paint = (code: string, text: string) => `\x1b[${code}m${text}\x1b[0m`;
// the journal keeps whole WhatsApp texts (UPI links included); one screen line each is enough to follow the story
const MAX_DETAIL = 160;
const short = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL - 1).trimEnd()}…` : flat;
};

const db = new PrismaClient();
const repo = new AgentRepository(db);
let after = process.argv.includes("--all") ? new Date(0) : new Date();

console.log(paint("1", "\n  Sutra agents · live\n") + paint("2", "  Orchestrator · Sales · Production · Inventory · Finance  (Ctrl+C to stop)\n"));

function banner(text: string) {
  const width = Math.max(40, (process.stdout.columns ?? 100) - 2);
  const line = `  ${text}`.slice(0, width - 2);
  console.log(paint("1;30;102", line.padEnd(width - 2)));
}

async function tick() {
  for (const s of await repo.stepsAfter(after)) {
    after = s.createdAt;
    const time = s.createdAt.toLocaleTimeString("en-IN", { hour12: false, timeZone: "Asia/Kolkata" });
    const who = paint(`1;${COLOURS[s.agent] ?? "37"}`, `${ICONS[s.agent] ?? "•"} ${s.agent.padEnd(12)}`);
    const order = paint("2", (s.orderCode ?? "").padEnd(9));
    const brain = s.brain && s.brain !== "rules" ? paint("2;35", `  [${s.brain}]`) : s.brain === "rules" ? paint("2", "  [rules]") : "";
    const deal = DEAL[s.action];
    const action = deal ? paint(deal.colour, `${deal.icon} ${s.action}`) : paint("1", s.action);
    console.log(`${paint("2", time)}  ${who} ${order} ${action}: ${short(s.detail)}${brain}`);
    if (s.action === "deal agreed") banner(`✅  DEAL AGREED · ${s.orderCode ?? ""} · ${short(s.detail)}`);
  }
}

setInterval(() => void tick().catch((err) => console.error(err.message)), 600);
process.on("SIGINT", async () => {
  await db.$disconnect();
  process.exit(0);
});

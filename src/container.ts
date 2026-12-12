// Composition root: the only place that knows concrete classes. Everything else depends on what it is given.
import type { PrismaClient } from "@prisma/client";
import type { Env } from "./config/env.js";
import { createPrisma } from "./core/db.js";
import type { Logger } from "./core/logger.js";
import { createRepositories, PrismaUnitOfWork, type Repositories, type UnitOfWork } from "./data/unit-of-work.js";
import { EventBus } from "./events/event-bus.js";
import { ClaudeVoiceParser } from "./ai/claude-voice-parser.js";
import { RuleVoiceParser } from "./ai/rule-voice-parser.js";
import { FallbackVoiceParser, type VoiceParser } from "./ai/voice-parser.js";
import { systemClock, type Clock } from "./shared/time.js";
import { TokenService } from "./modules/auth/token.service.js";
import { LogOtpSender } from "./modules/auth/otp-sender.js";
import { AuthService } from "./modules/auth/auth.service.js";
import { StockService } from "./modules/stock/stock.service.js";
import { registerLowStockWatcher } from "./modules/stock/low-stock.watcher.js";
import { InvoiceService } from "./modules/invoices/invoice.service.js";
import { VoiceService } from "./modules/voice/voice.service.js";
import { VoiceActionRegistry } from "./modules/voice/voice.registry.js";
import { KhataService } from "./modules/khata/khata.service.js";
import { AlertService } from "./modules/alerts/alert.service.js";
import { HomeService } from "./modules/producers/home.service.js";
import { LabourService } from "./modules/labour/labour.service.js";
import { InventoryService } from "./modules/inventory/inventory.service.js";
import { OnboardingService } from "./modules/onboarding/onboarding.service.js";
import { InvoicePdfRenderer } from "./modules/invoices/invoice-pdf.js";
import { BillService } from "./modules/bills/bill.service.js";
import { FallbackBillReader, type BillReader } from "./modules/bills/bill-reader.js";
import { ClaudeBillReader } from "./modules/bills/claude-bill-reader.js";
import { SampleBillReader } from "./modules/bills/sample-bills.js";
import { TextBillReader } from "./modules/bills/bill-text-parser.js";
import { GstService } from "./modules/gst/gst.service.js";
import { GstRepository } from "./modules/gst/gst.repository.js";
import { LocalFileStore, type FileStore } from "./core/file-store.js";
import { ClaudeTranslator, FallbackTranslator, NoTranslator, type Translator } from "./ai/translator.js";
import { gatewayFromEnv } from "./ai/keyhopper-gateway.js";
import { GroqVoiceParser } from "./ai/groq-voice-parser.js";
import { GroqTranslator } from "./ai/groq-translator.js";
import { ClaudeStoryWriter, TemplateStoryWriter, type StoryWriter } from "./ai/story-writer.js";
import { OrderService } from "./modules/orders/order.service.js";
import { CatalogService } from "./modules/catalog/catalog.service.js";
import { SharpImageCleaner } from "./modules/catalog/image-cleaner.js";
import { QuoteService } from "./modules/quotes/quote.service.js";
import { CapacityService } from "./modules/capacity/capacity.service.js";
import { MarketService } from "./modules/market/market.service.js";
import { PriceWatch } from "./modules/stock/price-watch.js";
import { ClusterRepository } from "./modules/cluster/cluster.repository.js";
import { ClusterService } from "./modules/cluster/cluster.service.js";
import { CloudWhatsAppSender, LogWhatsAppSender, WhatsAppBot, type WhatsAppSender } from "./modules/whatsapp/whatsapp.js";
import { PrivacyService } from "./modules/privacy/privacy.service.js";
import { SchemeService } from "./modules/schemes/scheme.service.js";
import { ScaleService } from "./modules/scale/scale.service.js";
import { ExpenseService } from "./modules/expenses/expense.service.js";
import { BriefService } from "./modules/brief/brief.service.js";
import { AgentRepository } from "./agents/agent.repository.js";
import { AgentJournal } from "./agents/journal.js";
import { AgentDeskService } from "./agents/agent-desk.service.js";
import { ChainBrain, type AgentBrain } from "./agents/brain.js";
import { KeyhopperBrain } from "./agents/keyhopper-brain.js";
import { ClaudeBrain } from "./agents/claude-brain.js";
import { AgentRunner } from "./agents/agent-runner.js";
import { AgentInboxRepository } from "./agents/agent-inbox.repository.js";
import { AgentChores } from "./agents/agent-chores.js";
import { AdvanceReminder } from "./agents/advance-reminder.js";
import { postgresCheckpointer } from "./agents/checkpointer.js";

export type Container = {
  env: Env;
  logger: Logger;
  prisma: PrismaClient;
  repos: Repositories;
  uow: UnitOfWork;
  tokens: TokenService;
  auth: AuthService;
  stock: StockService;
  invoices: InvoiceService;
  voice: VoiceService;
  khata: KhataService;
  alerts: AlertService;
  home: HomeService;
  labour: LabourService;
  inventory: InventoryService;
  onboarding: OnboardingService;
  bills: BillService;
  gst: GstService;
  orders: OrderService;
  catalog: CatalogService;
  capacity: CapacityService;
  market: MarketService;
  prices: PriceWatch;
  cluster: ClusterService;
  whatsapp: WhatsAppBot;
  privacy: PrivacyService;
  schemes: SchemeService;
  scale: ScaleService;
  expenses: ExpenseService;
  brief: BriefService;
  agents: AgentRunner | null;
  /** AG3: the agents at work, for the owner's home page (read-only; works whether or not this instance runs them). */
  agentDesk: AgentDeskService;
  /** Who reads voice notes and translates: "claude+groq+rules", "groq+rules", "claude+rules" or "rules". */
  aiMode: string;
  uploadsDir: string;
};

export function buildContainer(env: Env, logger: Logger, clock: Clock = systemClock, uploadsDir = "uploads"): Container {
  const prisma = createPrisma(env.DATABASE_URL);
  const repos = createRepositories(prisma);
  const uow = new PrismaUnitOfWork(prisma);
  const bus = new EventBus(logger);

  // Free-tier keys (GROQ_API_KEYS, …) through keyhopper: used after Claude, before the rules. SUTRA_AI=off turns both off.
  const freeAi = env.SUTRA_AI === "off" ? null : gatewayFromEnv(process.env);
  const aiMode = [env.aiEnabled ? "claude" : null, freeAi ? "groq" : null, "rules"].filter(Boolean).join("+");
  const voiceParser: VoiceParser = new FallbackVoiceParser([
    ...(env.aiEnabled ? [new ClaudeVoiceParser(env.ANTHROPIC_API_KEY, logger)] : []),
    ...(freeAi ? [new GroqVoiceParser(freeAi, logger)] : []),
    new RuleVoiceParser(),
  ]);

  const tokens = new TokenService(env.JWT_ACCESS_SECRET, env.JWT_REFRESH_SECRET);
  const devOtp = env.isDev && env.DEV_OTP ? env.DEV_OTP : null;
  const auth = new AuthService(repos.auth, tokens, new LogOtpSender(logger), clock, devOtp);

  const stock = new StockService(repos, repos.producers, clock, uow);
  const invoices = new InvoiceService(repos.invoices, repos.producers, new InvoicePdfRenderer());
  const labour = new LabourService(repos, uow, clock);
  const prices = new PriceWatch(prisma);
  const inventory = new InventoryService(repos, uow, invoices, labour, stock, bus, clock, prices);
  const voice = new VoiceService(repos, uow, voiceParser, VoiceActionRegistry.withDefaults(), inventory, bus, clock);
  const khata = new KhataService(repos.khata, repos.producers, clock, bus);
  const alerts = new AlertService(repos.alerts);
  const gstRepo = new GstRepository(prisma);
  const gst = new GstService(gstRepo, repos, clock);
  const schemes = new SchemeService(repos, gstRepo, clock);
  const expenses = new ExpenseService(repos, clock);
  const home = new HomeService(repos, stock, labour, inventory, gst, expenses, clock);
  const brief = new BriefService(repos, stock, labour, expenses, clock);
  const billReader: BillReader = new FallbackBillReader(
    [
      ...(env.aiEnabled ? [new ClaudeBillReader(env.ANTHROPIC_API_KEY, logger)] : []),
      new TextBillReader(() => clock.now()), // the phone's own reading: works with the AI off, and if the AI call fails
      new SampleBillReader(() => clock.now()),
    ],
  );
  const files: FileStore = new LocalFileStore(uploadsDir);
  const bills = new BillService(repos, uow, billReader, files, clock, env.aiEnabled, prices);
  const translators: Translator[] = [
    ...(env.aiEnabled ? [new ClaudeTranslator(env.ANTHROPIC_API_KEY, logger)] : []),
    ...(freeAi ? [new GroqTranslator(freeAi, logger)] : []),
  ];
  const translator: Translator = translators.length ? new FallbackTranslator(translators) : new NoTranslator();
  const storyWriter: StoryWriter = env.aiEnabled ? new ClaudeStoryWriter(env.ANTHROPIC_API_KEY, logger) : new TemplateStoryWriter();
  const quotes = new QuoteService(repos, clock);
  const orders = new OrderService(repos, uow, inventory, translator, quotes, files, clock, bus);
  const capacity = new CapacityService(repos, quotes, clock);
  const market = new MarketService(repos, uow, quotes, invoices, translator, files, clock);
  const cluster = new ClusterService(new ClusterRepository(prisma), repos, uow, quotes, gst, schemes, clock);
  const waSender: WhatsAppSender = env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_TOKEN
    ? new CloudWhatsAppSender(env.WHATSAPP_PHONE_NUMBER_ID, env.WHATSAPP_TOKEN, logger)
    : new LogWhatsAppSender(logger);
  // AG1: order agents. Free keys through keyhopper first, then Claude, then each agent's rules.
  const agentBrains = [KeyhopperBrain.fromEnv(process.env, logger), env.aiEnabled ? new ClaudeBrain(env.ANTHROPIC_API_KEY, logger) : null];
  const agentBrain: AgentBrain = new ChainBrain(agentBrains.filter((b): b is NonNullable<typeof b> => b !== null));
  const agentRepo = new AgentRepository(prisma);
  const agentDeps = { repo: agentRepo, journal: new AgentJournal(agentRepo, logger), brain: agentBrain, repos, market, orders, quotes, stock, cluster, whatsapp: waSender, clock };
  const agentDesk = new AgentDeskService(agentRepo, clock);
  const agentInbox = new AgentInboxRepository(prisma);
  const agents = env.SUTRA_AGENTS === "on"
    ? new AgentRunner(
        agentDeps,
        () => postgresCheckpointer(env.DATABASE_URL),
        env.AGENT_BUSINESS_PHONE,
        logger,
        agentInbox,
        // how long a crashed instance's agent work waits before another picks it up (the soak test shortens it)
        { leaseMs: Number(process.env.AGENT_LEASE_MS) || undefined },
        new AgentChores(agentInbox, new AdvanceReminder(agentDeps), clock, logger, {
          remindMs: Number(process.env.ADVANCE_REMIND_MS) || undefined,
          graceMs: Number(process.env.AGENT_GRACE_MS) || undefined,
        }),
      )
    : null;
  agents?.register(bus);
  const whatsapp = new WhatsAppBot(repos, voice, waSender, agents ?? undefined);
  const privacy = new PrivacyService(prisma, clock);
  const scale = new ScaleService(prisma, repos, gst, clock, env.PUBLIC_BASE_URL);
  const catalog = new CatalogService(repos, storyWriter, new SharpImageCleaner(), files);
  const onboarding = new OnboardingService(repos, uow, auth, clock);

  registerLowStockWatcher(bus, stock, repos.alerts);

  return { env, logger, prisma, repos, uow, tokens, auth, stock, invoices, voice, khata, alerts, home, labour, inventory, onboarding, bills, gst, orders, catalog, capacity, market, prices, cluster, whatsapp, privacy, schemes, scale, expenses, brief, agents, agentDesk, uploadsDir, aiMode };
}

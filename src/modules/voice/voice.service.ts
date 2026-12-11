import type { Prisma } from "@prisma/client";
import { AppError } from "../../core/errors.js";
import type { Repositories, UnitOfWork } from "../../data/unit-of-work.js";
import type { EventBus } from "../../events/event-bus.js";
import { ITEM_FIELD, StoredVoiceActionSchema, type VoiceAction, type VoiceParser } from "../../ai/voice-parser.js";
import type { Clock } from "../../shared/time.js";
import { nameToLearn, settleItems, voiceNames, type Catalog } from "../aliases/learning.js";
import type { InventoryService } from "../inventory/inventory.service.js";
import type { ProducerProfile } from "../producers/producer.repository.js";
import type { ActionResult, ActionView, VoiceCatalog } from "./handlers/types.js";
import type { VoiceActionRegistry } from "./voice.registry.js";

/** The items the owner can choose from when Sutra is not sure which one was meant. */
export type ItemPick = { field: "productId" | "materialId"; options: { id: string; name: string; nameHi: string }[] };

export type VoiceActionPreview = VoiceAction & ActionView & { index: number; pick?: ItemPick };

export type VoicePreview = {
  entryId: string;
  transcript: string;
  replyHi: string;
  parser: string;
  /** False while an action is blocked, or its item still has to be chosen (`guessed`). */
  canSave: boolean;
  actions: VoiceActionPreview[];
};

/**
 * Voice entry in two steps (RULES B2 — AI drafts, people decide):
 * 1. preview: understand the note, store it, show what will be written. An item that was not clearly named is
 *    asked about ("कौन सा माल?"), never silently guessed; `fix` records the answer and learns the words (AL1).
 * 2. confirm: write exactly what was previewed, once, in one transaction.
 */
export class VoiceService {
  constructor(
    private readonly repos: Repositories,
    private readonly uow: UnitOfWork,
    private readonly parser: VoiceParser,
    private readonly registry: VoiceActionRegistry,
    private readonly inventory: InventoryService,
    private readonly bus: EventBus,
    private readonly clock: Clock,
  ) {}

  async preview(producerId: string, transcript: string): Promise<VoicePreview> {
    const producer = await this.producer(producerId);
    const catalog = await this.catalog(this.repos, producerId);
    const [workers, aliases] = await Promise.all([this.repos.labour.workers(producerId), this.repos.aliases.list(producerId)]);
    const learned = voiceNames(aliases);
    const items = itemsOf(catalog);
    const parsed = await this.parser.parse(transcript, {
      products: items.products,
      materials: [...catalog.materials.values()],
      workers: workers.map((w) => ({ id: w.id, name: w.name })),
      learned,
    });
    const actions = settleItems(parsed?.actions ?? [], learned, items).filter((a) => this.registry.get(a.kind)?.isValid(a, catalog));
    if (!parsed || actions.length === 0) {
      throw new AppError(422, "NOT_UNDERSTOOD", "Didn't catch that. Try: “aaj 6 saree bani, 4 Jaipur bheji”", {
        hi: "समझ नहीं आया। ऐसे बोलें: “आज 6 साड़ी बनी, 4 जयपुर भेजी”",
      });
    }
    const entry = await this.repos.voice.create({
      producerId, transcript, parser: parsed.parser, parsed: { actions, replyHi: parsed.replyHi } as Prisma.InputJsonValue,
    });
    return this.view(producer, catalog, { entryId: entry.id, transcript, replyHi: parsed.replyHi, parser: parsed.parser }, actions);
  }

  /**
   * The owner says which item an action meant. The words they used for it are remembered for next time, unless
   * those words clearly name another item (then it was a mishearing, not a nickname).
   */
  async fix(producerId: string, entryId: string, index: number, targetId: string): Promise<VoicePreview> {
    const producer = await this.producer(producerId);
    const entry = await this.repos.voice.find(producerId, entryId);
    if (!entry) throw AppError.notFound("Voice entry");
    if (entry.confirmedAt) throw AppError.conflict("ALREADY_SAVED", "This entry was already saved");
    const actions = readStoredActions(entry.parsed);
    const action = actions[index];
    const field = action ? ITEM_FIELD[action.kind] : undefined;
    if (!action || !field) throw AppError.badRequest("NOT_AN_ITEM", "This line has no item to choose");
    const catalog = await this.catalog(this.repos, producerId);
    const known = field === "productId" ? catalog.products.has(targetId) : catalog.materials.has(targetId);
    if (!known) throw AppError.badRequest("BAD_ITEM", "Choose one of your own items");

    const learn = nameToLearn(action, targetId, itemsOf(catalog));
    actions[index] = { ...action, [field]: targetId, guessed: false };
    const replyHi = (entry.parsed as { replyHi?: string } | null)?.replyHi ?? "";
    const saved = await this.repos.voice.revise(
      producerId, entryId, { actions, replyHi } as Prisma.InputJsonValue, entry.firstParsed === null ? (entry.parsed as Prisma.InputJsonValue) : null,
    );
    if (!saved) throw AppError.conflict("ALREADY_SAVED", "This entry was already saved");
    if (learn) await this.repos.aliases.learn(producerId, learn);
    return this.view(producer, catalog, { entryId, transcript: entry.transcript, replyHi, parser: entry.parser }, actions);
  }

  async confirm(producerId: string, entryId: string): Promise<{ results: ActionResult[] }> {
    const producer = await this.producer(producerId);
    const consumed = new Set<string>();

    const results = await this.uow.run(async (repos) => {
      const entry = await repos.voice.find(producerId, entryId);
      if (!entry) throw AppError.notFound("Voice entry");
      const actions = readStoredActions(entry.parsed);
      if (actions.some((a) => a.guessed)) {
        throw new AppError(422, "CHOOSE_ITEM", "Choose which item you meant first", { hi: "पहले बताएँ कौन सा माल था" });
      }
      const now = this.clock.now();
      if (!(await repos.voice.claim(producerId, entryId, now))) {
        throw AppError.conflict("ALREADY_SAVED", "This entry was already saved");
      }
      const catalog = await this.catalog(repos, producerId);
      const out: ActionResult[] = [];
      for (const action of actions) {
        const handler = this.registry.get(action.kind);
        if (!handler || !handler.isValid(action, catalog)) continue;
        const result = await handler.execute(action, { repos, producer, catalog, transcript: entry.transcript, now, inventory: this.inventory });
        result.consumedMaterialIds?.forEach((id) => consumed.add(id));
        out.push(result);
      }
      return out;
    });

    if (consumed.size) await this.bus.publish("stock.materialsConsumed", { producerId, materialIds: [...consumed] });
    return { results };
  }

  private async view(
    producer: ProducerProfile, catalog: VoiceCatalog, head: Omit<VoicePreview, "canSave" | "actions">, actions: VoiceAction[],
  ): Promise<VoicePreview> {
    const items = itemsOf(catalog);
    const views = await Promise.all(
      actions.map(async (a, index) => {
        const described = await this.registry.get(a.kind)!.describe(a, { repos: this.repos, producer, catalog });
        const field = ITEM_FIELD[a.kind];
        const options = field === "productId" ? items.products : field === "materialId" ? items.materials : [];
        return { ...a, ...described, index, ...(field && options.length > 1 ? { pick: { field, options } } : {}) };
      }),
    );
    return { ...head, canSave: views.every((v) => !v.blocked && !v.guessed), actions: views };
  }

  private async producer(producerId: string): Promise<ProducerProfile> {
    const p = await this.repos.producers.findProfile(producerId);
    if (!p) throw AppError.notFound("Producer");
    return p;
  }

  private async catalog(repos: Repositories, producerId: string): Promise<VoiceCatalog> {
    const [products, materials] = await Promise.all([repos.stock.products(producerId), repos.stock.materialBrief(producerId)]);
    return {
      products: new Map(products.map((p) => [p.id, { id: p.id, name: p.name, nameHi: p.nameHi, stock: p.stock }])),
      materials: new Map(materials.map((m) => [m.id, m])),
    };
  }
}

const itemsOf = (c: VoiceCatalog): Catalog => ({
  products: [...c.products.values()].map(({ id, name, nameHi }) => ({ id, name, nameHi })),
  materials: [...c.materials.values()].map(({ id, name, nameHi }) => ({ id, name, nameHi })),
});

/** The stored draft is our own JSON, but re-validate it: never trust a blob blindly. */
function readStoredActions(parsed: Prisma.JsonValue): VoiceAction[] {
  const actions = (parsed as { actions?: unknown } | null)?.actions;
  if (!Array.isArray(actions)) return [];
  return actions.flatMap((a) => {
    const r = StoredVoiceActionSchema.safeParse(a);
    return r.success ? [r.data] : [];
  });
}

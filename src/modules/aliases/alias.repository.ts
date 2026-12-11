import type { AliasKind } from "@prisma/client";
import type { DbClient } from "../../core/db.js";

export type AliasRow = { kind: AliasKind; scope: string; phrase: string; heard: string; targetId: string };

/** AL1: names the owner taught Sutra by correcting it. */
export class AliasRepository {
  constructor(private readonly db: DbClient) {}

  list(producerId: string, kind?: AliasKind): Promise<AliasRow[]> {
    return this.db.alias.findMany({
      where: { producerId, ...(kind ? { kind } : {}) },
      select: { kind: true, scope: true, phrase: true, heard: true, targetId: true },
      orderBy: [{ uses: "desc" }, { updatedAt: "desc" }],
      take: 500,
    });
  }

  /** Remember (or re-point) a name. Saying it again makes it count more. */
  async learn(producerId: string, a: AliasRow): Promise<void> {
    if (!a.phrase) return;
    await this.db.alias.upsert({
      where: { producerId_kind_scope_phrase: { producerId, kind: a.kind, scope: a.scope, phrase: a.phrase } },
      create: { producerId, ...a },
      update: { targetId: a.targetId, heard: a.heard, uses: { increment: 1 } },
    });
  }
}

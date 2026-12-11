import type { Prisma } from "@prisma/client";
import type { DbClient } from "../../core/db.js";

export class VoiceRepository {
  constructor(private readonly db: DbClient) {}

  create(data: { producerId: string; transcript: string; parsed: Prisma.InputJsonValue; parser: string }) {
    return this.db.voiceEntry.create({ data });
  }

  find(producerId: string, id: string) {
    return this.db.voiceEntry.findFirst({ where: { id, producerId } });
  }

  /**
   * The owner corrected the draft. The first reading is kept once (`firstParsed`), so what Sutra misunderstood can
   * be measured later. False once the entry is saved.
   */
  async revise(producerId: string, id: string, parsed: Prisma.InputJsonValue, firstParsed: Prisma.InputJsonValue | null): Promise<boolean> {
    const r = await this.db.voiceEntry.updateMany({
      where: { id, producerId, confirmedAt: null },
      data: { parsed, ...(firstParsed !== null ? { firstParsed } : {}) },
    });
    return r.count === 1;
  }

  /** Claim the entry for confirmation. Returns false if it was already confirmed (double tap / retry). */
  async claim(producerId: string, id: string, at: Date): Promise<boolean> {
    const r = await this.db.voiceEntry.updateMany({ where: { id, producerId, confirmedAt: null }, data: { confirmedAt: at } });
    return r.count === 1;
  }
}

import { describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrivacyService } from "./privacy.service.js";

const clock = { now: () => new Date("2026-12-12T10:00:00Z") };
const BUYER_PHONE = "+919700000002";

/** A Prisma stand-in: every model method resolves, and the calls are recorded to check what was asked. */
function fakeDb(user: Record<string, unknown>, buyer: unknown = null) {
  const calls: { model: string; method: string; args: unknown }[] = [];
  const model = (name: string) => new Proxy({}, {
    get: (_t, method: string) => async (args: unknown) => {
      calls.push({ model: name, method, args });
      if (name === "user" && method === "findUnique") return user;
      if (name === "buyer" && method === "findUnique") return buyer;
      if (name === "inboundMessage" && method === "findMany") return [{ text: "need 30 dupattas", status: "DONE", receivedAt: clock.now(), handledAt: clock.now() }];
      return method.startsWith("find") ? null : { count: 1 };
    },
  });
  const db = new Proxy({}, {
    get: (_t, name: string) => name === "$transaction" ? async (fn: (tx: unknown) => Promise<unknown>) => fn(db) : model(name),
  });
  return { db: db as unknown as PrismaClient, calls };
}

describe("privacy: a buyer's stored WhatsApps (DPDP)", () => {
  const user = { id: "u1", phone: BUYER_PHONE, role: "BUYER", producerId: null, buyerId: null };

  it("are part of the buyer's data export", async () => {
    const { db, calls } = fakeDb(user);
    const out = await new PrivacyService(db, clock).export("u1");
    expect(out.data.whatsappMessages).toEqual([expect.objectContaining({ text: "need 30 dupattas" })]);
    expect(calls).toContainEqual(expect.objectContaining({ model: "inboundMessage", method: "findMany", args: expect.objectContaining({ where: { fromPhone: BUYER_PHONE } }) }));
  });

  it("are deleted with the account", async () => {
    const { db, calls } = fakeDb(user);
    await new PrivacyService(db, clock).deleteAccount("u1");
    expect(calls).toContainEqual({ model: "inboundMessage", method: "deleteMany", args: { where: { fromPhone: BUYER_PHONE } } });
  });
});

describe("privacy: a buyer's order chats in the export", () => {
  const user = { id: "u2", phone: BUYER_PHONE, role: "BUYER", producerId: null, buyerId: "b1" };
  const at = clock.now();
  const buyer = {
    id: "b1",
    orders: [{
      code: "SUT-1", invoices: [], dealPlan: { key: "WITH_CLUSTER", floor: 3340 },
      messages: [
        { id: "m1", sender: "BUYER", text: "Need 400 sarees", textHi: null, textEn: "Need 400 sarees", internal: false, createdAt: at },
        { id: "m2", sender: "SUTRA", text: "🤖 सौदा पक्का ✅ मार्जिन 10.1%", textHi: "🤖 सौदा पक्का ✅ मार्जिन 10.1%", textEn: "Deal ✅ 400 × ₹3,350", internal: false, createdAt: at },
      ],
    }],
  };

  it("leave out owner-only notes and Sutra's Hindi lines for the owner", async () => {
    const { db, calls } = fakeDb(user, buyer);
    const out = await new PrivacyService(db, clock).export("u2");
    const asked = calls.find((c) => c.model === "buyer" && c.method === "findUnique")!.args;
    expect(JSON.stringify(asked)).toContain('"internal":false');
    const text = JSON.stringify(out.data.buyer);
    expect(text).toContain("Deal ✅ 400 × ₹3,350");
    expect(text).not.toContain("मार्जिन");
    expect(text).not.toContain("floor");
  });
});

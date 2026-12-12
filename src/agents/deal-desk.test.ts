import { describe, expect, it } from "vitest";
import {
  buildOptions,
  buyerReplyTask,
  BuyerReplySchema,
  ceil10,
  concession,
  dealText,
  MAX_ROUNDS,
  mergeReply,
  MIN_MARGIN,
  nextMove,
  type DealContext,
  type DealOption,
  type Move,
  type Negotiation,
  offerText,
  openingMove,
  type OptionsInput,
  type PartnerCapacity,
  readBuyerReply,
  walkText,
} from "./deal-desk.js";

// The demo: 500 Chanderi silk-cotton sarees by 30 Dec; our looms make none by then; the cluster has 282.
const partner = (maker: string, capacity: number, rate: number): PartnerCapacity => ({
  producerId: maker.toLowerCase().replace(/\s+/g, "-"),
  productId: `p-${maker.toLowerCase().replace(/\s+/g, "-")}`,
  maker,
  capacity,
  rate,
});
const CLUSTER: PartnerCapacity[] = [
  partner("Bano Weaves", 48, 3200),
  partner("Ramesh Weaving Centre", 46, 3200),
  partner("Rehman Silk House", 35, 3330),
  partner("Koli Hathkargha", 31, 3330),
  partner("Shabana Handloom", 30, 3330),
  partner("Vishwakarma Textiles", 29, 3070),
  partner("Farida Chanderi", 25, 3200),
  partner("Sitaram Handloom", 23, 3070),
  partner("Kamla Bai Koli", 15, 3070),
];
const DEMO: OptionsInput = {
  qty: 500,
  wantedBy: "2026-12-30",
  listRate: 3070,
  ownUnitCost: 2708,
  ownProducerId: "us",
  ownProductId: "sc",
  ownMaker: "Chanderi Weaves",
  ownByWanted: 0,
  ownFullDate: "2027-03-20",
  partners: CLUSTER,
  restDate: "2027-02-10",
};
const CTX: DealContext = {
  code: "ORD-1042",
  qty: 500,
  product: "Chanderi Silk-Cotton Saree",
  productHi: "चंदेरी सिल्क-कॉटन साड़ी",
  wantedBy: "2026-12-30",
  buyer: "Meera Textiles",
};

const sum = (o: DealOption) => o.sources.reduce((a, s) => a + s.qty, 0);
const option = (opts: DealOption[], key: DealOption["key"]) => opts.find((o) => o.key === key)!;

/** A price we agreed must never be below that option's floor. */
function expectAcceptSafe(move: Move, opts: DealOption[]) {
  if (move.kind === "ACCEPT") expect(move.price).toBeGreaterThanOrEqual(option(opts, move.key).floor);
}

describe("ceil10 / concession", () => {
  it("rounds up to the next ₹10, without float noise", () => {
    expect(ceil10(3008.89)).toBe(3010);
    expect(ceil10(3010)).toBe(3010);
    expect(ceil10(2709 / 0.9)).toBe(3010);
  });

  it("ask, then half way, then floor", () => {
    const o = { ask: 3430, floor: 3330 } as DealOption;
    expect(concession(o, 1)).toBe(3430);
    expect(concession(o, 2)).toBe(3380);
    expect(concession(o, 3)).toBe(3330);
    expect(concession(o, 7)).toBe(3330);
  });
});

describe("buildOptions", () => {
  it("own looms can do it all on time → one OWN_ON_TIME option", () => {
    const opts = buildOptions({ ...DEMO, ownByWanted: 600 });
    expect(opts.map((o) => o.key)).toEqual(["OWN_ON_TIME"]);
    const [o] = opts;
    expect(o!.sources).toEqual([{ who: "OWN", producerId: "us", productId: "sc", maker: "Chanderi Weaves", qty: 500, unitCost: 2708, by: "2026-12-30" }]);
    expect(o!.onTime).toBe(500);
    expect(o!.unitCost).toBe(2708);
    expect(o!.floor).toBe(3010); // ceil10(2708 / 0.9)
    expect(o!.ask).toBe(3070); // list rate is above the floor
  });

  it("the demo: cluster partners cheapest first, our looms finish the rest; and an own-only later option", () => {
    const opts = buildOptions(DEMO);
    expect(opts.map((o) => o.key)).toEqual(["WITH_CLUSTER", "OWN_LATER"]);
    const cluster = opts[0]!;
    expect(sum(cluster)).toBe(500);
    expect(cluster.sources.map((s) => [s.maker, s.qty])).toEqual([
      ["Vishwakarma Textiles", 29],
      ["Sitaram Handloom", 23],
      ["Kamla Bai Koli", 15],
      ["Bano Weaves", 48],
      ["Ramesh Weaving Centre", 46],
      ["Farida Chanderi", 25],
      ["Rehman Silk House", 35],
      ["Koli Hathkargha", 31],
      ["Shabana Handloom", 30],
      ["Chanderi Weaves", 218],
    ]);
    expect(cluster.onTime).toBe(282);
    expect(cluster.deliverBy).toBe("2027-02-10");
    expect(cluster.unitCost).toBe(2993.03); // (67×3070 + 119×3200 + 96×3330 + 218×2708) / 500
    expect(cluster.floor).toBe(3330);
    expect(cluster.ask).toBe(3430); // ceil10(3330 × 1.03)
    expect(cluster.floor * (1 - MIN_MARGIN)).toBeGreaterThanOrEqual(cluster.unitCost);

    const later = opts[1]!;
    expect(later.sources).toHaveLength(1);
    expect(later.sources[0]).toMatchObject({ who: "OWN", qty: 500, by: "2027-03-20" });
    expect(later.onTime).toBe(0);
    expect(later.deliverBy).toBe("2027-03-20");
    expect(later.floor).toBe(3010);
    expect(later.ask).toBe(3070);
  });

  it("own pieces by the date go first; partners with nothing assigned are left out", () => {
    const opts = buildOptions({ ...DEMO, qty: 100, ownByWanted: 60, ownFullDate: "2027-01-20", restDate: null });
    const cluster = option(opts, "WITH_CLUSTER");
    expect(cluster.sources.map((s) => [s.who, s.maker, s.qty])).toEqual([
      ["OWN", "Chanderi Weaves", 60],
      ["PARTNER", "Vishwakarma Textiles", 29],
      ["PARTNER", "Sitaram Handloom", 11],
    ]);
    expect(cluster.onTime).toBe(100);
    expect(cluster.deliverBy).toBe("2026-12-30");
    // own-only later: the 60 ready by the date still show as ready then
    const later = option(opts, "OWN_LATER");
    expect(later.sources.map((s) => [s.qty, s.by])).toEqual([
      [60, "2026-12-30"],
      [40, "2027-01-20"],
    ]);
    expect(later.onTime).toBe(60);
  });

  it("ties on rate: larger capacity first", () => {
    const opts = buildOptions({ ...DEMO, qty: 50, partners: [partner("Small", 10, 3000), partner("Big", 40, 3000)], restDate: null });
    expect(opts[0]!.sources.map((s) => s.maker)).toEqual(["Big", "Small"]);
  });

  it("something left and no rest date → no WITH_CLUSTER", () => {
    expect(buildOptions({ ...DEMO, restDate: null }).map((o) => o.key)).toEqual(["OWN_LATER"]);
  });

  it("nothing possible → empty", () => {
    expect(buildOptions({ ...DEMO, partners: [], ownFullDate: null })).toEqual([]);
    expect(buildOptions({ ...DEMO, partners: [partner("Idle", 0, 3000)], ownFullDate: null })).toEqual([]);
  });
});

describe("openingMove", () => {
  const opts = buildOptions(DEMO);
  const onTime = buildOptions({ ...DEMO, ownByWanted: 500 });

  it("one on-time option and no target (or a target at the ask) → NONE", () => {
    expect(openingMove(null, onTime)).toEqual({ kind: "NONE" });
    expect(openingMove(3100, onTime)).toEqual({ kind: "NONE" });
    expect(openingMove(2800, [])).toEqual({ kind: "NONE" });
  });

  it("a target at or above the round-2 price is accepted, earliest delivery first", () => {
    expect(openingMove(3380, opts)).toEqual({ kind: "ACCEPT", key: "WITH_CLUSTER", price: 3380 });
    expect(openingMove(3040, opts)).toEqual({ kind: "ACCEPT", key: "OWN_LATER", price: 3040 });
    expect(openingMove(3040, onTime)).toEqual({ kind: "ACCEPT", key: "OWN_ON_TIME", price: 3040 });
  });

  it("a low target → COUNTER round 1 with every option at its ask", () => {
    expect(openingMove(2800, opts)).toEqual({
      kind: "COUNTER",
      negotiation: { round: 1, offers: { WITH_CLUSTER: 3430, OWN_LATER: 3070 }, buyerLast: 2800, status: "OPEN", agreed: null },
      final: false,
    });
    expect(openingMove(null, opts).kind).toBe("COUNTER");
  });
});

describe("nextMove", () => {
  const opts = buildOptions(DEMO);
  const n1: Negotiation = { round: 1, offers: { WITH_CLUSTER: 3430, OWN_LATER: 3070 }, buyerLast: 2800, status: "OPEN", agreed: null };

  it("REJECT → walk at the earliest option's floor", () => {
    expect(nextMove(n1, { intent: "REJECT", price: null, option: null }, opts)).toEqual({ kind: "WALK", key: "WITH_CLUSTER", best: 3330 });
  });

  it("ACCEPT without a price → our current offer for the named, or earliest, option", () => {
    expect(nextMove(n1, { intent: "ACCEPT", price: null, option: "OWN_LATER" }, opts)).toEqual({ kind: "ACCEPT", key: "OWN_LATER", price: 3070 });
    expect(nextMove(n1, { intent: "ACCEPT", price: null, option: null }, opts)).toEqual({ kind: "ACCEPT", key: "WITH_CLUSTER", price: 3430 });
  });

  it("a price is aimed at the option whose offer is closest above it", () => {
    // 3000 is closest below OWN_LATER's 3070; 3000 < 3040 (its round-2 price) → counter
    const m = nextMove(n1, { intent: "COUNTER", price: 3000, option: null }, opts);
    expect(m).toEqual({
      kind: "COUNTER",
      negotiation: { round: 2, offers: { WITH_CLUSTER: 3380, OWN_LATER: 3040 }, buyerLast: 3000, status: "OPEN", agreed: null },
      final: false,
    });
    // 3050 ≥ OWN_LATER's round-2 price → accept at 3050
    expect(nextMove(n1, { intent: "COUNTER", price: 3050, option: null }, opts)).toEqual({ kind: "ACCEPT", key: "OWN_LATER", price: 3050 });
    // above every offer → the earliest-delivery option, at their price
    expect(nextMove(n1, { intent: "COUNTER", price: 3500, option: null }, opts)).toEqual({ kind: "ACCEPT", key: "WITH_CLUSTER", price: 3500 });
  });

  it("never offers an option below the price the buyer just named", () => {
    // the demo haggle: ₹3,200 is aimed at WITH_CLUSTER (3430); OWN_LATER's round-2 price (3040) would undercut the buyer
    const m = nextMove(n1, { intent: "COUNTER", price: 3200, option: null }, opts);
    if (m.kind !== "COUNTER") throw new Error("expected a counter");
    expect(m.negotiation.offers).toEqual({ WITH_CLUSTER: 3380, OWN_LATER: 3200 });
    for (const v of Object.values(m.negotiation.offers)) expect(v).toBeGreaterThanOrEqual(3200);
    const text = offerText(m.negotiation, opts, CTX, false).en;
    expect(text).not.toContain("can't do ₹3,200");
    expect(text).toContain("₹3,200/pc works only with the later delivery");
  });

  it("round 2 → round 3 is final; below the floor after final → walk", () => {
    const n2: Negotiation = { round: 2, offers: { WITH_CLUSTER: 3380, OWN_LATER: 3040 }, buyerLast: 2950, status: "OPEN", agreed: null };
    const m = nextMove(n2, { intent: "COUNTER", price: 3100, option: "WITH_CLUSTER" }, opts);
    expect(m).toEqual({
      kind: "COUNTER",
      // OWN_LATER's floor 3010 is below the buyer's own 3100: offered at their price, never under it
      negotiation: { round: 3, offers: { WITH_CLUSTER: 3330, OWN_LATER: 3100 }, buyerLast: 3100, status: "OPEN", agreed: null },
      final: true,
    });
    if (m.kind !== "COUNTER") throw new Error("expected a counter");
    expect(nextMove(m.negotiation, { intent: "COUNTER", price: 3200, option: "WITH_CLUSTER" }, opts)).toEqual({ kind: "WALK", key: "WITH_CLUSTER", best: 3330 });
    expect(nextMove(m.negotiation, { intent: "COUNTER", price: 3330, option: "WITH_CLUSTER" }, opts)).toEqual({ kind: "ACCEPT", key: "WITH_CLUSTER", price: 3330 });
  });

  it("a question, or a counter with no price, repeats the offer", () => {
    expect(nextMove(n1, { intent: "QUESTION", price: null, option: null }, opts)).toEqual({ kind: "COUNTER", negotiation: n1, final: false });
    const n3 = { ...n1, round: MAX_ROUNDS };
    expect(nextMove(n3, { intent: "COUNTER", price: null, option: null }, opts)).toEqual({ kind: "COUNTER", negotiation: n3, final: true });
  });

  it("never accepts below an option's floor, whatever the buyer says", () => {
    let n: Negotiation = n1;
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      n = { ...n, round, offers: { WITH_CLUSTER: concession(opts[0]!, round), OWN_LATER: concession(opts[1]!, round) } };
      for (let p = 2000; p <= 3600; p += 10) {
        for (const opt of [null, "WITH_CLUSTER", "OWN_LATER"] as const) {
          for (const intent of ["ACCEPT", "COUNTER"] as const) expectAcceptSafe(nextMove(n, { intent, price: p, option: opt }, opts), opts);
        }
      }
      expectAcceptSafe(nextMove(n, { intent: "ACCEPT", price: null, option: null }, opts), opts);
    }
    for (let p = 2000; p <= 3600; p += 10) expectAcceptSafe(openingMove(p, opts), opts);
  });
});

describe("readBuyerReply / mergeReply", () => {
  const opts = buildOptions(DEMO);
  const onTime = buildOptions({ ...DEMO, ownByWanted: 500 });

  it("accept words, English and Hindi", () => {
    for (const t of ["ok done", "Okay, go ahead", "deal", "theek hai", "chalega ji", "haan pakka", "ठीक है", "हाँ चलेगा", "ok no problem"]) {
      expect(readBuyerReply(t, opts)).toEqual({ intent: "ACCEPT", price: null, option: null });
    }
  });

  it("reject words, and reject beats accept", () => {
    for (const t of ["no", "not interested", "cancel it", "too costly", "nahi chalega", "rehne do", "नहीं", "no deal"]) {
      expect(readBuyerReply(t, opts).intent).toBe("REJECT");
    }
  });

  it("a price is a counter, even next to a 'no'", () => {
    expect(readBuyerReply("2950 and all by 30 Dec", opts)).toEqual({ intent: "COUNTER", price: 2950, option: "WITH_CLUSTER" });
    expect(readBuyerReply("too costly, ₹2,900 max", opts)).toEqual({ intent: "COUNTER", price: 2900, option: null });
    expect(readBuyerReply("ok at 3000/pc", opts)).toEqual({ intent: "ACCEPT", price: 3000, option: null });
    expect(readBuyerReply("rs 2950", opts).price).toBe(2950);
    expect(readBuyerReply("@2950", opts).price).toBe(2950);
  });

  it("ignores quantities, dates, phones and UTRs", () => {
    expect(readBuyerReply("500 pieces at 2900", opts).price).toBe(2900);
    expect(readBuyerReply("send 500 sarees", opts).price).toBeNull();
    expect(readBuyerReply("by 30/12 please, call 9876543210", opts).price).toBeNull();
    expect(readBuyerReply("paid UTR 412345678901", opts).price).toBeNull();
    expect(readBuyerReply("what about 30 Dec?", opts)).toEqual({ intent: "QUESTION", price: null, option: null });
  });

  it("which option", () => {
    expect(readBuyerReply("the later one is fine", opts).option).toBe("OWN_LATER");
    expect(readBuyerReply("baad me chalega", opts).option).toBe("OWN_LATER");
    expect(readBuyerReply("jaldi chahiye", opts).option).toBe("WITH_CLUSTER");
    expect(readBuyerReply("on time please", onTime).option).toBe("OWN_ON_TIME");
    expect(readBuyerReply("option 2 ok", opts).option).toBe("OWN_LATER");
    expect(readBuyerReply("first one", opts).option).toBe("WITH_CLUSTER");
    expect(readBuyerReply("later", onTime).option).toBeNull(); // not on the table
  });

  it("mergeReply keeps the model only where the text backs it", () => {
    const text = "can you do 2,950 for the cluster one";
    expect(mergeReply(null, text, opts)).toEqual(readBuyerReply(text, opts));
    expect(mergeReply({ intent: "COUNTER", price: 2950, option: "WITH_CLUSTER" }, text, opts)).toEqual({ intent: "COUNTER", price: 2950, option: "WITH_CLUSTER" });
    // invented price → rules price; option not on the table → rules option
    expect(mergeReply({ intent: "COUNTER", price: 2900, option: "OWN_ON_TIME" }, text, opts)).toEqual({ intent: "COUNTER", price: 2950, option: "WITH_CLUSTER" });
    // a counter with no price anywhere → the rules decide the intent
    expect(mergeReply({ intent: "COUNTER", price: 2900, option: null }, "ok done", opts)).toEqual({ intent: "ACCEPT", price: null, option: null });
    // the model can read intent the rules miss
    expect(mergeReply({ intent: "ACCEPT", price: null, option: null }, "lets go with that", opts).intent).toBe("ACCEPT");
  });

  it("buyerReplyTask puts the options and our offers in the prompt", () => {
    const n: Negotiation = { round: 1, offers: { WITH_CLUSTER: 3430, OWN_LATER: 3070 }, buyerLast: 2800, status: "OPEN", agreed: null };
    const task = buyerReplyTask("2950?", opts, n);
    expect(task.schema).toBe(BuyerReplySchema);
    expect(task.prompt).toContain("WITH_CLUSTER");
    expect(task.prompt).toContain("₹3430");
    expect(task.prompt).toContain("2950?");
  });
});

describe("texts", () => {
  const opts = buildOptions(DEMO);
  const n1: Negotiation = { round: 1, offers: { WITH_CLUSTER: 3430, OWN_LATER: 3070 }, buyerLast: 2800, status: "OPEN", agreed: null };

  it("offerText: numbered options with prices and totals from the negotiation", () => {
    const { en, hi } = offerText(n1, opts, CTX, false);
    expect(en).toContain("1) 282 by 30 Dec, remaining 218 by 10 Feb (9 partner makers from our cluster join in): ₹3,430/pc, total ₹17,15,000");
    expect(en).toContain("2) All 500 by 20 Mar, made in our own unit: ₹3,070/pc, total ₹15,35,000");
    expect(en).toContain("₹2,800/pc");
    expect(en).not.toContain("final");
    expect(hi).toContain("🤖 Sutra ने मोलभाव किया");
    expect(hi).toContain("₹3,430");
    expect(en.length).toBeLessThan(700);
    expect(hi.length).toBeLessThan(700);
    expect(offerText({ ...n1, round: 3 }, opts, CTX, true).en).toContain("best and final");
  });

  it("dealText and walkText", () => {
    const cluster = opts[0]!;
    const deal = dealText(cluster, 3380, CTX, 2800);
    expect(deal.en).toMatch(/^Deal ✅/);
    expect(deal.en).toContain("₹3,380/pc, total ₹16,90,000");
    expect(deal.marginPct).toBe(11.4); // (3380 - 2993.03) / 3380
    expect(deal.hi).toContain("₹2,800");
    expect(deal.hi).toContain("11.4%");
    const walk = walkText(cluster, 3330, CTX, 3100);
    expect(walk.en).toContain("₹3,330/pc");
    expect(walk.en).toContain("3 days");
    expect(walk.hi).toContain("₹3,100");
    for (const t of [deal.en, deal.hi, walk.en, walk.hi]) expect(t.length).toBeLessThan(700);
  });
});

describe("the demo story", () => {
  it("₹2,800 → counter → ₹2,950 'all by 30 Dec' → counter → 'ok done' → deal above the floor", () => {
    const opts = buildOptions(DEMO);
    expect(opts.map((o) => o.key)).toEqual(["WITH_CLUSTER", "OWN_LATER"]);
    for (const o of opts) {
      expect(sum(o)).toBe(500);
      expect(o.floor).toBeGreaterThanOrEqual(o.unitCost / (1 - MIN_MARGIN));
      expect(o.ask).toBeGreaterThanOrEqual(o.floor);
    }

    const open = openingMove(2800, opts);
    expect(open.kind).toBe("COUNTER");
    if (open.kind !== "COUNTER") throw new Error("expected a counter");
    expect(open.negotiation.round).toBe(1);
    expect(open.final).toBe(false);

    const reply = readBuyerReply("2950 and all by 30 Dec", opts);
    expect(reply).toEqual({ intent: "COUNTER", price: 2950, option: "WITH_CLUSTER" });
    const second = nextMove(open.negotiation, reply, opts);
    // 2950 is below WITH_CLUSTER's round-2 price (3380), so we step down once
    expect(second.kind).toBe("COUNTER");
    if (second.kind !== "COUNTER") throw new Error("expected a counter");
    expect(second.negotiation).toMatchObject({ round: 2, offers: { WITH_CLUSTER: 3380, OWN_LATER: 3040 }, buyerLast: 2950 });
    expect(second.final).toBe(false);
    expect(offerText(second.negotiation, opts, CTX, second.final).en).toContain("₹3,380/pc");

    const done = nextMove(second.negotiation, readBuyerReply("ok done", opts), opts);
    expect(done).toEqual({ kind: "ACCEPT", key: "WITH_CLUSTER", price: 3380 });
    expectAcceptSafe(done, opts);
    expectAcceptSafe(open, opts);
    expectAcceptSafe(second, opts);
    const deal = dealText(option(opts, "WITH_CLUSTER"), 3380, CTX, 2800);
    expect(deal.marginPct).toBeGreaterThanOrEqual(MIN_MARGIN * 100);
  });
});

import { describe, expect, it } from "vitest";
import { makeGstin, validateGstin } from "../../shared/gst/gstin.js";
import { checkBill } from "./bill-checks.js";
import { matchMaterial, parseBillText, repairGstin, TextBillReader } from "./bill-text-parser.js";

const materials = [
  { id: "m-zari", name: "Zari (gold)", unit: "kg" },
  { id: "m-cotton", name: "Cotton yarn", unit: "kg" },
  { id: "m-silk", name: "Silk yarn", unit: "kg" },
];
const own = makeGstin("Madhya Pradesh", "ABCPR1234K");
const ctx = { materials, ownGstin: own, producerState: "Madhya Pradesh", today: "2026-12-10" };

const zariGstin = makeGstin("Gujarat", "AAMFM4821Q");
const cottonGstin = makeGstin("Madhya Pradesh", "AABCB7310K");

describe("reading a bill from the phone's text (no AI)", () => {
  it("reads a printed out-of-state bill, fixing an OCR slip in the GSTIN", () => {
    const slipped = zariGstin.slice(0, 9) + "Z" + zariGstin.slice(10); // the phone saw 2 as Z
    const text = [
      "MAHALAXMI ZARI WORKS",
      "12, Ring Road, Surat, Gujarat - 395002",
      `GSTIN : ${slipped} | Ph: 98250 41122`,
      "TAX INVOICE",
      "Invoice No. : MZW/2627/0418 | Date : 08/12/2026",
      `Bill To : Rohit Handloom, Chanderi | GSTIN : ${own}`,
      "Sr | Description of Goods | HSN | Qty | Unit | Rate | Amount",
      "1 | Tested Zari Thread (Gold) 2/30 | 5605 | 4.000 | kg | 9,150.00 | 36,600.00",
      "Total | 4.000 | 36,600.00",
      "Taxable Value | 36,600.00",
      "IGST @ 5 % | 1,830.00",
      "Grand Total | ₹ 38,430.00",
      "Rupees Thirty Eight Thousand Four Hundred Thirty Only",
    ].join("\n");
    const bill = parseBillText(text, ctx)!;
    expect(bill).toMatchObject({
      supplierName: "Mahalaxmi Zari Works",
      supplierGstin: zariGstin,
      billNo: "MZW/2627/0418",
      billDate: "2026-12-08",
      taxable: 36600,
      cgst: 0,
      sgst: 0,
      igst: 1830,
      total: 38430,
    });
    expect(bill.items).toEqual([
      { description: "Tested Zari Thread (Gold) 2/30", hsn: "5605", qty: 4, unit: "kg", rate: 9150, materialId: "m-zari" },
    ]);
    const checks = checkBill(bill);
    expect(checks.gstin.valid).toBe(true);
    expect(checks.mathOk).toBe(true);
    expect(checks.itc).toBe(1830);
  });

  it("reads a local bill: wrapped description, 25kg, short date, CGST + SGST", () => {
    const slipped = cottonGstin.slice(0, 10) + "O" + cottonGstin.slice(11); // 0 read as O
    const text = [
      "Burhanpur Cotton Yarn Co.",
      "Station Road, Burhanpur (M.P.)",
      `GSTIN ${slipped}`,
      "Bill No: BCY-7752 Dt. 9-12-26",
      "M/s: Rohit Handloom",
      "Cotton Yarn 100s Combed (Bleached)",
      "1 | 5205 | 25kg | 455 | 11,375",
      "CGST 2.5% 284.38",
      "SGST 2.5% 284.38",
      "Total 11,943.76",
    ].join("\n");
    const bill = parseBillText(text, ctx)!;
    expect(bill.supplierName).toBe("Burhanpur Cotton Yarn Co.");
    expect(bill.supplierGstin).toBe(cottonGstin);
    expect(bill.billNo).toBe("BCY-7752");
    expect(bill.billDate).toBe("2026-12-09");
    expect(bill.items).toEqual([
      { description: "Cotton Yarn 100s Combed (Bleached)", hsn: "5205", qty: 25, unit: "kg", rate: 455, materialId: "m-cotton" },
    ]);
    expect(bill).toMatchObject({ taxable: 11375, cgst: 284.38, sgst: 284.38, igst: 0, total: 11943.76 });
    expect(checkBill(bill).mathOk).toBe(true);
  });

  it("works out the tax when only the grand total is printed, and keeps a real GSTIN typo visible", () => {
    const good = makeGstin("Gujarat", "AAPFG5512M");
    const typo = good.slice(0, 9) + (good[9] === "3" ? "8" : "3") + good.slice(10); // printed wrong on the bill itself
    const text = [
      "SHREE GANESH YARN AGENCY",
      "Tax Invoice | Original for Recipient",
      `GSTIN: ${typo}`,
      "Invoice # SGY/1193 | 07 Dec 2026",
      "1. | Mulberry Raw Silk Yarn 20/22 D | 3 | Kg | 5650 | 16950",
      "Grand Total | 17,797.50",
    ].join("\n");
    const bill = parseBillText(text, ctx)!;
    expect(bill.supplierName).toBe("Shree Ganesh Yarn Agency");
    expect(bill.billNo).toBe("SGY/1193");
    expect(bill.billDate).toBe("2026-12-07");
    expect(bill.items[0]).toMatchObject({ description: "Mulberry Raw Silk Yarn 20/22 D", qty: 3, unit: "kg", rate: 5650, materialId: "m-silk" });
    // Gujarat → Madhya Pradesh is inter-state: all of the tax is IGST
    expect(bill).toMatchObject({ taxable: 16950, igst: 847.5, cgst: 0, total: 17797.5 });
    expect(bill.supplierGstin).toBe(typo);
    expect(checkBill(bill).itcAtRisk).toBe(true);
  });

  it("never takes the buyer's own GSTIN as the supplier's", () => {
    const text = [`GSTIN ${own}`, "Raju Traders", "1 | Zari | 2 | kg | 100 | 200", "Total 210"].join("\n");
    expect(parseBillText(text, ctx)!.supplierGstin).toBe("");
  });

  it("ignores a future date (a misread) and uses today", () => {
    const text = ["Raju Traders", "Date: 25/12/2026", "1 | Zari | 2 | kg | 100 | 200"].join("\n");
    expect(parseBillText(text, ctx)!.billDate).toBe("2026-12-10");
  });

  it("gives up on text that is not a bill", () => {
    expect(parseBillText("Happy Diwali to all our customers", ctx)).toBeNull();
    expect(parseBillText("", ctx)).toBeNull();
  });

  it("repairs look-alike characters only where the GSTIN layout demands it", () => {
    const g = makeGstin("Gujarat", "AAMFM4821Q");
    expect(repairGstin(g.replace("AAMFM", "AAMFM").slice(0, 7) + "4B21Q" + g.slice(12))).toBe(g.slice(0, 7) + "4821Q" + g.slice(12));
    expect(validateGstin(repairGstin(g.slice(0, 2).replace("2", "Z") + g.slice(2))!).valid).toBe(true);
    expect(repairGstin("HELLOWORLD12345")).toBeNull();
  });

  it("matches a bill line to the right material, or none", () => {
    expect(matchMaterial("Tested Zari Thread (Gold) 2/30", materials)).toBe("m-zari");
    expect(matchMaterial("Mulberry Raw Silk Yarn", materials)).toBe("m-silk");
    expect(matchMaterial("Packing tape", materials)).toBe("");
  });

  it("reads a handwritten-style Hindi bill: Hindi item names, Devanagari digits, कुल योग, दिनांक", () => {
    const hiMaterials = [
      { id: "m-zari", name: "Zari (gold)", nameHi: "ज़री", unit: "kg" },
      { id: "m-silk", name: "Silk yarn", nameHi: "रेशम धागा", unit: "kg" },
    ];
    const text = [
      "Raju Traders",
      "बिल नं. 418 | दिनांक ०७/१२/२०२६",
      "1 | ज़री सुनहरी | 2 | किलो | 9000 | 18000",
      "2 | रेशम धागा | ३ | किलो | 5600 | 16800",
      "कुल योग | 34800",
    ].join("\n");
    const bill = parseBillText(text, { ...ctx, materials: hiMaterials })!;
    expect(bill.billNo).toBe("418");
    expect(bill.billDate).toBe("2026-12-07");
    expect(bill.items).toEqual([
      { description: "ज़री सुनहरी", hsn: "", qty: 2, unit: "kg", rate: 9000, materialId: "m-zari" },
      { description: "रेशम धागा", hsn: "", qty: 3, unit: "kg", rate: 5600, materialId: "m-silk" },
    ]);
    expect(bill).toMatchObject({ taxable: 34800, total: 34800 });
  });

  it("the reader steps aside when there is no text, so the chain can fall back", async () => {
    const reader = new TextBillReader(() => new Date("2026-12-10T06:00:00Z"));
    expect(await reader.read({ image: null, text: "", sampleKey: "zari", producerState: "Madhya Pradesh" }, materials)).toBeNull();
    const r = await reader.read({ image: null, text: "Raju Traders\n1 | Zari | 2 | kg | 100 | 200", sampleKey: null, producerState: "Madhya Pradesh" }, materials);
    expect(r?.parser).toBe("phone");
  });
});

// The morning summary (A1): what happened yesterday and what needs doing today, in a few spoken sentences.
// Pure: the caller loads the numbers. Only non-zero facts are said, so a quiet day is a short message.
import { inr } from "../shared/money.js";

export type BriefFacts = {
  firstName: string;
  yesterdaySales: number;
  yesterdayInvoices: number;
  yesterdayExpenses: number;
  toReceive: number;
  overdueReceive: number;
  overdueCount: number;
  lowMaterials: string[];
  lowMaterialsHi: string[];
  newRequests: number;
  wagesOverdue: number;
  monthProfit: number;
  monthLabel: string;
};

export type BriefLine = { kind: "SALES" | "COLLECT" | "STOCK" | "ORDERS" | "WAGES" | "PROFIT" | "COSTS"; hi: string; en: string; route: string };

export function briefLines(f: BriefFacts): BriefLine[] {
  const lines: BriefLine[] = [];
  lines.push(
    f.yesterdaySales > 0
      ? { kind: "SALES", hi: `कल ${inr(f.yesterdaySales)} की बिक्री हुई (${f.yesterdayInvoices} बिल)।`, en: `Yesterday's sales: ${inr(f.yesterdaySales)} (${f.yesterdayInvoices} bill${f.yesterdayInvoices === 1 ? "" : "s"}).`, route: "/gst" }
      : { kind: "SALES", hi: "कल कोई बिक्री नहीं लिखी गई।", en: "No sales were recorded yesterday.", route: "/inventory" },
  );
  if (f.yesterdayExpenses > 0) lines.push({ kind: "COSTS", hi: `कल ${inr(f.yesterdayExpenses)} खर्च हुए।`, en: `${inr(f.yesterdayExpenses)} spent on running costs yesterday.`, route: "/profit" });
  if (f.newRequests > 0) lines.push({ kind: "ORDERS", hi: `${f.newRequests} नई माँग जवाब का इंतज़ार कर रही है।`, en: `${f.newRequests} new order request${f.newRequests === 1 ? " is" : "s are"} waiting for your answer.`, route: "/orders" });
  if (f.overdueCount > 0) {
    lines.push({ kind: "COLLECT", hi: `${f.overdueCount} लोगों का ${inr(f.overdueReceive)} देर से बाकी है। आज याद दिलाएँ।`, en: `${inr(f.overdueReceive)} is overdue from ${f.overdueCount} customer${f.overdueCount === 1 ? "" : "s"}. Send reminders today.`, route: "/khata" });
  } else if (f.toReceive > 0) {
    lines.push({ kind: "COLLECT", hi: `कुल ${inr(f.toReceive)} लेने हैं।`, en: `${inr(f.toReceive)} is still to be collected.`, route: "/khata" });
  }
  if (f.lowMaterials.length > 0) {
    lines.push({ kind: "STOCK", hi: `${f.lowMaterialsHi.slice(0, 3).join(", ")} कम है। ऑर्डर तैयार है, बस देखकर भेजें।`, en: `Running low: ${f.lowMaterials.slice(0, 3).join(", ")}. The purchase order is ready to check and send.`, route: "/purchase-plan" });
  }
  if (f.wagesOverdue > 0) lines.push({ kind: "WAGES", hi: `कारीगरों की ${inr(f.wagesOverdue)} मज़दूरी की तारीख़ निकल गई है।`, en: `${inr(f.wagesOverdue)} in wages is past its pay-by date.`, route: "/labour" });
  lines.push(
    f.monthProfit >= 0
      ? { kind: "PROFIT", hi: `${f.monthLabel} में अब तक ${inr(f.monthProfit)} का मुनाफ़ा।`, en: `Profit so far in ${f.monthLabel}: ${inr(f.monthProfit)}.`, route: "/profit" }
      : { kind: "PROFIT", hi: `${f.monthLabel} में अब तक ${inr(-f.monthProfit)} का घाटा। ख़र्च देखें।`, en: `${f.monthLabel} so far is ${inr(-f.monthProfit)} in loss. Check your costs.`, route: "/profit" },
  );
  return lines;
}

export function briefText(f: BriefFacts, lines = briefLines(f)) {
  return {
    hi: [`सुप्रभात ${f.firstName} जी।`, ...lines.map((l) => l.hi)].join(" "),
    en: [`Good morning, ${f.firstName}.`, ...lines.map((l) => l.en)].join(" "),
  };
}

const IST_MS = 5.5 * 3_600_000;

/** The IST calendar day ("2026-12-09") and whether it is past the hour the brief goes out. */
export function istMorning(now: Date, hour = 8): { day: string; due: boolean } {
  const ist = new Date(now.getTime() + IST_MS);
  return { day: ist.toISOString().slice(0, 10), due: ist.getUTCHours() >= hour };
}

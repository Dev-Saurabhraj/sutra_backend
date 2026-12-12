import { inr } from "../shared/money.js";
import { upiLink } from "../shared/upi.js";
import type { AgentName } from "./agent.repository.js";
import { advanceReminderText } from "./finance.agent.js";
import { Agent, type OrderStateT } from "./order-state.js";
import { REMINDED } from "./sweep-rules.js";

/** Finance's follow-up outside the graph: the one advance reminder the sweep found due. */
export class AdvanceReminder extends Agent {
  protected readonly agent: AgentName = "FINANCE";

  async remind(s: OrderStateT, amount: number, askedAt: Date): Promise<void> {
    const producer = await this.producer(s);
    if (!producer.upiId || !s.orderCode) return;
    const link = upiLink(producer.upiId, producer.businessName, amount, `Advance ${s.orderCode}`);
    const days = Math.max(1, Math.round((this.d.clock.now().getTime() - askedAt.getTime()) / 86_400_000));
    // the marker goes first: a crash between the two costs the reminder, it never sends a second one
    await this.log(s, REMINDED, `${inr(amount)} asked ${days} day${days === 1 ? "" : "s"} ago, not paid → one reminder, same UPI link`);
    const text = advanceReminderText({ code: s.orderCode, amount, upiId: producer.upiId, link });
    await this.tellBuyer(s, text.en, text.hi);
  }
}

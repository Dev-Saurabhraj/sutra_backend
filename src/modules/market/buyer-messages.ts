// What a buyer may read of an order's chat. Pure: rows in, the buyer's view out.
// The chat is shared with the maker, who also gets Sutra's owner-only notes there (the agents' plan with floor and
// margin) and Hindi lines that ride on the buyer's messages. The buyer sees none of that.

export type ChatRow = {
  id: string;
  sender: "BUYER" | "PRODUCER" | "SUTRA";
  text: string;
  textHi: string | null;
  textEn: string | null;
  internal: boolean;
  createdAt: Date;
};

export type BuyerChatMessage = { id: string; mine: boolean; createdAt: Date; text: string; original: string; translated: boolean };

/**
 * The words a buyer reads for one row, or null if the row is not for them.
 * - internal rows (owner-only notes) → null.
 * - SUTRA → textEn only: `text` / `textHi` carry the owner's Hindi line (bargaining, margin), never shown. No English → null.
 * - BUYER → their own text. PRODUCER → the English translation, or the maker's original when it could not be translated.
 */
export function buyerText(m: Pick<ChatRow, "sender" | "text" | "textEn" | "internal">): string | null {
  if (m.internal) return null;
  if (m.sender === "SUTRA") return m.textEn?.trim() ? m.textEn : null;
  if (m.sender === "BUYER") return m.text;
  return m.textEn ?? m.text;
}

/** The buyer's view of an order chat, oldest first as given. */
export function buyerMessages(rows: ChatRow[]): BuyerChatMessage[] {
  const out: BuyerChatMessage[] = [];
  for (const m of rows) {
    const text = buyerText(m);
    if (text === null) continue;
    out.push({
      id: m.id, mine: m.sender === "BUYER", createdAt: m.createdAt, text,
      // the maker's own words, to show when a note was translated; Sutra's rows have no other original for the buyer
      original: m.sender === "SUTRA" ? text : m.text,
      translated: m.sender === "PRODUCER" && !!m.textEn && m.textEn !== m.text,
    });
  }
  return out;
}

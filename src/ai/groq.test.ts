import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../core/logger.js";
import { GroqTranslator } from "./groq-translator.js";
import { GroqVoiceParser } from "./groq-voice-parser.js";
import type { ChatGateway } from "./keyhopper-gateway.js";
import { RuleVoiceParser } from "./rule-voice-parser.js";
import { FallbackTranslator, NoTranslator, type Translator } from "./translator.js";
import { FallbackVoiceParser, type VoiceContext } from "./voice-parser.js";

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

/** A gateway that answers with fixed text, or throws, and remembers what it was asked. */
function fakeGateway(answer: string | Error) {
  const asked: { messages: { role: string; content: string }[] }[] = [];
  const gw = {
    chat: async (req: { messages: { role: string; content: string }[] }) => {
      asked.push(req);
      if (answer instanceof Error) throw answer;
      return { choices: [{ message: { content: answer } }], _gateway: { provider: "groq", model: "openai/gpt-oss-120b" } };
    },
  } as unknown as ChatGateway;
  return { gw, asked };
}

const CTX: VoiceContext = {
  products: [{ id: "p-saree", name: "Silk-Cotton Saree", nameHi: "सिल्क-कॉटन साड़ी" }],
  materials: [],
  workers: [{ id: "w1", name: "Salim Ansari" }],
};

const action = { kind: "PRODUCE", productId: "p-saree", materialId: "", qty: 6, amount: 0, party: "", guessed: false, itemWords: "saree" };

describe("GroqVoiceParser", () => {
  it("returns the model's actions and says which model read the note", async () => {
    const { gw, asked } = fakeGateway(JSON.stringify({ actions: [action], replyHi: "6 साड़ी बनीं" }));
    const out = await new GroqVoiceParser(gw, logger).parse("aaj chhe saree bani", CTX);
    expect(out?.actions).toEqual([action]);
    expect(out?.parser).toBe("ai:groq/openai/gpt-oss-120b");
    // same instructions Claude gets, with the product list and the note
    expect(asked[0]!.messages[0]!.content).toContain("bookkeeping actions");
    expect(asked[0]!.messages[1]!.content).toContain("p-saree");
    expect(asked[0]!.messages[1]!.content).toContain("aaj chhe saree bani");
  });

  it("reads JSON wrapped in prose or a code fence", async () => {
    const { gw } = fakeGateway("Here you go:\n```json\n" + JSON.stringify({ actions: [action], replyHi: "ठीक" }) + "\n```");
    expect((await new GroqVoiceParser(gw, logger).parse("x", CTX))?.actions).toHaveLength(1);
  });

  it("a wrong shape or a failed call gives null, never throws", async () => {
    expect(await new GroqVoiceParser(fakeGateway('{"actions":[{"kind":"DANCE"}]}').gw, logger).parse("x", CTX)).toBeNull();
    expect(await new GroqVoiceParser(fakeGateway("no json here").gw, logger).parse("x", CTX)).toBeNull();
    expect(await new GroqVoiceParser(fakeGateway(new Error("429 everywhere")).gw, logger).parse("x", CTX)).toBeNull();
  });

  it("when the model is down, the rules still read the note", async () => {
    const chain = new FallbackVoiceParser([new GroqVoiceParser(fakeGateway(new Error("down")).gw, logger), new RuleVoiceParser()]);
    const out = await chain.parse("aaj 6 saree bani", CTX);
    expect(out?.parser).toBe("rules");
    expect(out?.actions[0]).toMatchObject({ kind: "PRODUCE", productId: "p-saree", qty: 6 });
  });
});

describe("GroqTranslator / FallbackTranslator", () => {
  it("translates and asks for the right language", async () => {
    const { gw, asked } = fakeGateway('{"text":"हमें 30 दिसंबर तक 500 साड़ियाँ चाहिए"}');
    expect(await new GroqTranslator(gw, logger).translate("Need 500 sarees by 30 Dec", "hi")).toBe("हमें 30 दिसंबर तक 500 साड़ियाँ चाहिए");
    expect(asked[0]!.messages[0]!.content).toContain("spoken Hindi");
    expect(asked[0]!.messages[0]!.content).toContain("Devanagari");
  });

  it("an empty answer or a failure gives null (the original is shown)", async () => {
    expect(await new GroqTranslator(fakeGateway('{"text":"  "}').gw, logger).translate("hi", "en")).toBeNull();
    expect(await new GroqTranslator(fakeGateway(new Error("timeout")).gw, logger).translate("hi", "en")).toBeNull();
  });

  it("the chain moves on until one translator answers", async () => {
    const broken: Translator = { translate: async () => null };
    const groq = new GroqTranslator(fakeGateway('{"text":"Ready by Friday"}').gw, logger);
    expect(await new FallbackTranslator([broken, groq]).translate("शुक्रवार तक तैयार", "en")).toBe("Ready by Friday");
    expect(await new FallbackTranslator([broken, new NoTranslator()]).translate("x", "en")).toBeNull();
  });
});

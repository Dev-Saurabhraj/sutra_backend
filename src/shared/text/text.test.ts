import { describe, expect, it } from "vitest";
import { firstNumber, isNumberWord } from "./number-words.js";
import { asciiDigits, containsPhrase, phraseKey, soundKey, soundsAlike, toLatin } from "./phrase.js";

describe("toLatin", () => {
  it("writes Hindi the way people type it on a phone", () => {
    expect(toLatin("सलीम")).toBe("saliim"); // long ī kept here; soundKey folds it
    expect(toLatin("रेशम")).toBe("resham");
    expect(toLatin("ज़री")).toBe("zarii");
    expect(toLatin("चंदेरी")).toBe("chanderii");
    expect(toLatin("Salim 2000")).toBe("Salim 2000");
  });

  it("reads Devanagari digits", () => {
    expect(asciiDigits("२५०० रुपये")).toBe("2500 रुपये");
  });
});

describe("soundKey / soundsAlike", () => {
  it("brings spellings of one name together across scripts", () => {
    expect(soundKey("Salim")).toBe(soundKey("सलीम"));
    expect(soundKey("saree")).toBe(soundKey("साड़ी"));
    expect(soundKey("resham")).toBe(soundKey("रेशम"));
    expect(soundKey("Chanderi")).toBe(soundKey("चंदेरी"));
  });

  it("allows one slip in a longer word, none in a short one", () => {
    expect(soundsAlike(soundKey("dupatte"), soundKey("dupatta"))).toBe(true);
    expect(soundsAlike(soundKey("salem"), soundKey("salim"))).toBe(true);
    expect(soundsAlike(soundKey("lal"), soundKey("nal"))).toBe(false);
  });

  it("never treats different counts as the same yarn", () => {
    expect(soundsAlike(soundKey("40s"), soundKey("60s"))).toBe(false);
  });
});

describe("phraseKey", () => {
  it("matches a learned phrase inside a sentence, in either script", () => {
    const learned = phraseKey("lal wali");
    expect(containsPhrase(phraseKey("aaj 4 lal wali bani"), learned)).toBe(true);
    expect(containsPhrase(phraseKey("आज 4 लाल वाली बनी"), learned)).toBe(true);
    expect(containsPhrase(phraseKey("aaj 4 neeli bani"), learned)).toBe(false);
  });
});

describe("firstNumber", () => {
  it.each([
    ["6 saree bani", 6],
    ["Salim ko do hazaar diye", 2000],
    ["do hazaar paanch sau mile", 2500],
    ["dedh sau meter aaya", 150],
    ["dhai hazaar ka bill", 2500],
    ["saade teen kilo resham", 3.5],
    ["paune do sau", 175],
    ["sava sau rupaye", 125],
    ["2 hazaar diye", 2000],
    ["1.5 lakh mile", 150000],
    ["२५०० रुपये मिले", 2500],
    ["दो हज़ार दिए", 2000],
    ["पच्चीस दुपट्टे बने", 25],
    ["Jaipur se 5,000 rupaye", 5000],
    ["namaste kaise ho", 0],
  ])("%s → %d", (text, n) => {
    expect(firstNumber(text)).toBe(n);
  });

  it("knows which words belong to a number", () => {
    expect(isNumberWord("hazaar")).toBe(true);
    expect(isNumberWord("saade")).toBe(true);
    expect(isNumberWord("saree")).toBe(false);
    expect(isNumberWord("constructor")).toBe(false);
  });
});

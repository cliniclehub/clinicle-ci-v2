import { describe, expect, it } from "vitest";

import { hasSetupChoices, initialGreeting, setupChoices, setupRequestLine } from "./initial-greeting.ts";

describe("the line after Set me up", () => {
  it("is written in the app's language, by region, with English for any other", () => {
    expect(setupRequestLine("en")).toBe(
      "Great. Tell me what you'd like help with, in your own words, and I'll set myself up for it. For example: \"sort my inbox every morning\" or \"research our competitors every week\".",
    );
    expect(setupRequestLine("es-MX")).toMatch(/^Genial\. Cuéntame/);
    expect(setupRequestLine("pt-BR")).toMatch(/^Ótimo\. Me conte/);
    expect(setupRequestLine("fr")).toBe(setupRequestLine("en"));
    expect(setupRequestLine(undefined)).toBe(setupRequestLine("en"));
  });

  it("leaves the greeting itself as it was", () => {
    expect(initialGreeting("Ava", "en")).toBe("Hi, I'm Ava. What would you like me to do?");
  });
});

describe("a new bot's greeting", () => {
  it("names the person by their first name, in the app's language", () => {
    expect(initialGreeting("Scout", "en", "Milind Soni")).toBe("Hi Milind, I'm Scout. What would you like me to do?");
    expect(initialGreeting("Scout", "es-MX", "  Ana  María ")).toBe("Hola Ana, soy Scout. ¿Qué te gustaría que hiciera?");
    expect(initialGreeting("Scout", "pt-BR", "João")).toBe("Oi João, eu sou Scout. O que você gostaria que eu fizesse?");
    expect(initialGreeting("Scout", "zh-TW", "王小明")).toBe("嗨 王小明，我是 Scout。你想要我幫你做什麼？");
    expect(initialGreeting("Scout", "zh-Hant")).toBe("嗨，我是 Scout。你想要我幫你做什麼？");
  });

  it("names no one when the person has not given a name", () => {
    for (const person of [undefined, "", "   "]) {
      expect(initialGreeting("Scout", "en", person)).toBe("Hi, I'm Scout. What would you like me to do?");
    }
  });
});

describe("a new bot's first lines in Arabic", () => {
  const ARABIC = /\p{Script=Arabic}/u;

  it("greets the person and names the bot in Arabic", () => {
    const line = initialGreeting("Atlas", "ar", "Sara");
    expect(line).toContain("Atlas");
    expect(line).toContain("Sara");
    expect(line).toMatch(ARABIC);
    expect(line).not.toBe(initialGreeting("Atlas", "en", "Sara"));
    expect(initialGreeting("Atlas", "ar-SA")).not.toContain("undefined");
  });

  it("offers the five setup answers in Arabic, by region too", () => {
    const choices = setupChoices("ar-SA");
    expect(choices).toHaveLength(5);
    for (const choice of choices) expect(choice).toMatch(ARABIC);
    expect(choices).toEqual(setupChoices("ar"));
    expect(hasSetupChoices("ar")).toBe(true);
    expect(hasSetupChoices("ar-EG")).toBe(true);
  });

  it("says the line after Set me up in Arabic", () => {
    expect(setupRequestLine("ar")).toMatch(ARABIC);
    expect(setupRequestLine("ar-AE")).toBe(setupRequestLine("ar"));
    expect(setupRequestLine("ar")).not.toBe(setupRequestLine("en"));
  });
});

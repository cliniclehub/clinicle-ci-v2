import { afterEach, describe, expect, it, vi } from "vitest";

type RequestBody = (model: string, messages: unknown[], stream: boolean) => Record<string, unknown>;
const runtime = vi.hoisted(() => ({ bodies: [] as RequestBody[] }));
vi.mock("./openai-chat.ts", () => ({
  createOpenAIChatRuntime: (options: { requestBody: RequestBody }) => {
    runtime.bodies.push(options.requestBody);
    return { adapter: { sendTurn: async () => {} }, dispose: async () => {} };
  },
}));

const { OpenAICompatDriver } = await import("./openai-compat.ts");

// A host that is not this machine, so no context-window copy of the model is made: the request names the model as is.
const OLLAMA_URL = "http://ollama.example.test:11434/v1";
const sent: { url: string; body: Record<string, unknown> | null }[] = [];

function fakeOllama(chatStatus = 200) {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null });
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "qwen2.5:7b", details: { family: "qwen2" } }] });
    if (url.endsWith("/api/version")) return Response.json({ version: "0.40.15" });
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "tools"] });
    if (url.endsWith("/chat/completions")) return new Response("{}", { status: chatStatus });
    return new Response("not found", { status: 404 });
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  runtime.bodies = [];
  sent.length = 0;
});

const create = (config: Record<string, unknown>) => OpenAICompatDriver.create({
  instanceId: "openai-compat-1", displayName: "Ollama", enabled: true,
  config: OpenAICompatDriver.decodeConfig({ url: OLLAMA_URL, catalog: "ollama", key: "ollama", ...config }),
  environment: {},
});

describe("keep_alive on an Ollama server", () => {
  it("keeps the model until Ollama stops by default, or as long as the server's setting says", async () => {
    fakeOllama();
    await create({});
    await create({ keepLoadedMinutes: 30 });
    await create({ keepLoadedMinutes: 0 });
    expect(runtime.bodies.map((body) => body("qwen2.5:7b", [], true).keep_alive)).toEqual([-1, "30m", 0]);
  });

  it("is never sent to a server that isn't Ollama", async () => {
    fakeOllama();
    await OpenAICompatDriver.create({
      instanceId: "openai-compat-2", displayName: "Hosted", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", key: "synthetic-not-a-secret", keepLoadedMinutes: 30 }),
      environment: {},
    });
    expect(runtime.bodies[0]!("x", [], true)).not.toHaveProperty("keep_alive");
  });

  it("refuses a setting it can't send", () => {
    expect(() => OpenAICompatDriver.decodeConfig({ url: OLLAMA_URL, keepLoadedMinutes: 1441 })).toThrow(/keepLoadedMinutes/);
    expect(() => OpenAICompatDriver.decodeConfig({ url: OLLAMA_URL, keepLoadedMinutes: -2 })).toThrow(/keepLoadedMinutes/);
    expect(() => OpenAICompatDriver.decodeConfig({ url: OLLAMA_URL, warmOnStart: "no" })).toThrow(/warmOnStart/);
    expect(OpenAICompatDriver.decodeConfig({ url: OLLAMA_URL, keepLoadedMinutes: -1, warmOnStart: false })).toMatchObject({ keepLoadedMinutes: -1, warmOnStart: false });
  });
});

describe("warming a model", () => {
  it("asks for one token with the server's keep_alive and throws away the answer", async () => {
    fakeOllama();
    const instance = await create({ keepLoadedMinutes: 120 });
    await instance.warmModel!("qwen2.5:7b");
    const warm = sent.filter(({ url }) => url.endsWith("/chat/completions"));
    expect(warm).toEqual([{ url: `${OLLAMA_URL}/chat/completions`, body: {
      model: "qwen2.5:7b", messages: [{ role: "user", content: "Hi" }], max_tokens: 1, temperature: 0, stream: false, keep_alive: "120m",
    } }]);
  });

  it("says Ollama refused a model it doesn't have", async () => {
    fakeOllama(404);
    const instance = await create({});
    await expect(instance.warmModel!("missing")).rejects.toMatchObject({ status: 404 });
  });

  it("is not offered by a server that isn't Ollama", async () => {
    fakeOllama();
    const instance = await OpenAICompatDriver.create({
      instanceId: "openai-compat-2", displayName: "Hosted", enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url: "https://api.example.test/v1", key: "synthetic-not-a-secret" }),
      environment: {},
    });
    expect(instance.warmModel).toBeUndefined();
  });
});

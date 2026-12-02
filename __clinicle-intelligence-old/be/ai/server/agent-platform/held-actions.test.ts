// An action whose title, details or data hold a saved password or other secret is refused as it is about to be sent:
// nothing goes out, the refusal names the part and never the value, and it is not tried again (DECISIONS 109). Synthetic
// values only, held by the server's own Vault scrubber (index.ts registers HeldSecrets so).
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { HeldSecrets } from "../vault-store.ts";
import type { ActionRequest } from "./actions.ts";
import { platformFixture, unscoped } from "./platform.testkit.ts";

const PLAIN = "Synthetic-held-pass-41";
const QUOTED = "synthetic\"quote\\slash-52";
/** A backslash and an n, two characters: a text with a line break there is written so in the body alone. */
const AS_SENT = "synthetic-two\\nparts-63";
const PHRASE = "synthetic horse battery staple";
const TWO_LINES = "synthetic-line-one\nsynthetic-line-two";
const TRAILING = "synthetic-trailing-74 ";
const BARRED = "synthetic|barred|85";
const DIGITS = "48213977";

const removals: Array<() => void> = [];
afterEach(() => { while (removals.length) removals.pop()!(); });

/** The Vault's scrubber over these saved values; `save` changes what it holds. */
function vault(...values: string[]) {
  let saved = values;
  let version = 1;
  const held = new HeldSecrets({ get version() { return version; }, secretValues: () => saved });
  removals.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
  return { save: (...next: string[]) => { saved = next; version += 1; } };
}

interface Sent { url: string; headers: Record<string, string>; body: string }

function world(answers: Array<number | Error> = []) {
  const sent: Sent[] = [];
  const fixture = platformFixture({
    fetch: (async (url: unknown, init: RequestInit) => {
      sent.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body) });
      const answer = answers.shift() ?? 200;
      if (answer instanceof Error) throw answer;
      return new Response(null, { status: answer });
    }) as typeof fetch,
  });
  const { platform, people } = fixture;
  const tool = platform.actions.saveTool({ name: "Ticketing", kind: "webhook", url: "http://127.0.0.1:9/hook" }, people.admin);
  const approved = (input: Partial<ActionRequest> = {}, toolId = tool.id, who = people.alice) => {
    const { id } = platform.actions.request(who, "task-bot", toolId, { title: "Open a ticket", detail: "", ...input });
    platform.actions.decide(id, who, true);
    return id;
  };
  const stored = (id: string) => unscoped(platform.db).get<{ status: string; result_json: string | null; attempts: number }>("SELECT status, result_json, attempts FROM action_receipts WHERE id = ?", id)!;
  /** Every text this server wrote about what happened: results, audit rows, run errors, checkpoints and findings. */
  const written = () => JSON.stringify([
    unscoped(platform.db).all("SELECT result_json FROM action_receipts"), platform.audit.list({ limit: 500 }),
    unscoped(platform.db).all("SELECT error FROM workflow_runs"), unscoped(platform.db).all("SELECT error FROM workflow_steps"),
    unscoped(platform.db).all("SELECT detail FROM workflow_checkpoints"), unscoped(platform.db).all("SELECT result_json FROM task_findings"),
  ]);
  return { fixture, platform, people, tool, sent, approved, stored, written };
}

const refusal = (part: string) => `Not sent: the action's ${part} ${part === "details" ? "contain" : "contains"} a saved password or other secret.`;
const unicodeEscaped = (text: string) => [...text].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

describe("an action holding a saved value is not sent", () => {
  const cases: Array<[string, string, Partial<ActionRequest>, "title" | "detail" | "data"]> = [
    ["the title", PLAIN, { title: `Reset ${PLAIN} today` }, "title"],
    ["the details", PLAIN, { detail: `Use ${PLAIN}.` }, "detail"],
    ["a data value, deep", PLAIN, { payload: { note: { list: ["a", PLAIN] } } }, "data"],
    ["a data key", PLAIN, { payload: { note: { [PLAIN]: 1 } } }, "data"],
    ["a number in the data", DIGITS, { payload: { pin: Number(DIGITS) } }, "data"],
    ["a one-line text holding a quote and a backslash", QUOTED, { detail: QUOTED }, "detail"],
    ["a JSON string written inside another", QUOTED, { detail: JSON.stringify(JSON.stringify({ password: QUOTED })) }, "detail"],
    ["JSON \\u escapes", PLAIN, { payload: { blob: unicodeEscaped(PLAIN) } }, "data"],
    ["the body's own escaping only", AS_SENT, { detail: AS_SENT.replace("\\n", "\n") }, "detail"],
    ["the body's own escaping of the data only", AS_SENT, { payload: { v: AS_SENT.replace("\\n", "\n") } }, "data"],
    ["other spacing", PHRASE, { detail: PHRASE.replace(" ", "  ").replace(" battery ", "\nbattery\t") }, "detail"],
    ["two lines on one", TWO_LINES, { payload: { v: TWO_LINES.replace("\n", " ") } }, "data"],
    ["an end the request trimmed", TRAILING, { title: `Key ${TRAILING}` }, "title"],
    ["a table's escaped bars", BARRED, { detail: BARRED.replaceAll("|", "\\|") }, "detail"],
    ["other spacing inside a JSON string", PHRASE, { detail: JSON.stringify(PHRASE.replace(" ", "\n")) }, "detail"],
    ["the title first, when several parts hold it", PLAIN, { title: PLAIN, detail: PLAIN, payload: { v: PLAIN } }, "title"],
  ];

  it.each(cases)("refuses it in %s", async (_name, value, input, field) => {
    vault(value);
    const { platform, sent, approved, stored, written } = world();
    const id = approved(input);
    const words = refusal({ title: "title", detail: "details", data: "data" }[field]);
    expect(await platform.actions.execute(id)).toEqual({ status: "failed", result: { error: words, heldField: field } });
    expect(sent).toHaveLength(0);
    expect(stored(id)).toMatchObject({ status: "failed", attempts: 1 });
    expect(platform.actions.get(id)).toMatchObject({ status: "failed", heldField: field });
    expect(platform.audit.list({ action: "action.execute" })).toMatchObject([{ targetId: id, outcome: "denied", detail: { error: words, heldField: field } }]);
    expect(written().includes(value) || written().includes(JSON.stringify(value).slice(1, -1))).toBe(false);
  });

  it.each([
    ["the task tool's name", "tool", "task tool's name"],
    ["the requester's address", "requester", "requester's name"],
    ["the action's id, which is also its idempotency key", "id", "action's id"],
  ])("refuses it in %s", async (_name, field, part) => {
    const saved = vault();
    const { platform, sent, approved } = world();
    const id = approved();
    saved.save(field === "tool" ? "Ticketing" : field === "requester" ? "alice@clinic.test" : id.slice(4, 18));
    expect(await platform.actions.execute(id)).toEqual({ status: "failed", result: { error: `Not sent: the ${part} contains a saved password or other secret.`, heldField: field } });
    expect(sent).toHaveLength(0);
  });

  it.each<[string, string, Partial<ActionRequest>]>([
    ["runs from the title into the details", "xq9\",\"detail\":\"zz7", { title: "Txq9", detail: "zz7 more" }],
    ["runs from the details into the data", "zz7\",\"payload\":{\"k", { detail: "Send zz7", payload: { k: 1 } }],
    ["is one of the body's own field names", "requestedBy", {}],
  ])("refuses a value that only the whole body holds: it %s", async (_name, value, input) => {
    vault(value);
    const { platform, sent, approved, stored, written } = world();
    const id = approved(input);
    const words = refusal("request");
    expect(await platform.actions.execute(id)).toEqual({ status: "failed", result: { error: words, heldField: "request" } });
    expect(sent).toHaveLength(0);
    expect(stored(id)).toMatchObject({ status: "failed", attempts: 1 });
    expect(platform.actions.get(id)).toMatchObject({ status: "failed", heldField: "request" });
    expect(platform.audit.list({ action: "action.execute" })).toMatchObject([{ targetId: id, outcome: "denied", detail: { error: words, heldField: "request" } }]);
    expect(written().includes(value) || written().includes(JSON.stringify(value).slice(1, -1))).toBe(false);
  });

  it("sends an action holding no saved value while values are held", async () => {
    vault(PLAIN, QUOTED, PHRASE, TWO_LINES, TRAILING, BARRED, DIGITS);
    const { platform, sent, approved } = world();
    const id = approved({ title: "Synthetic horse", detail: "battery staple, line one, trailing \\n \\u0041 a|b", payload: { n: 4821397, list: ["pass", 41] } });
    expect(await platform.actions.execute(id)).toEqual({ status: "done", result: { status: 200 } });
    expect(sent).toHaveLength(1);
  });
});

describe("the check is made as the action is sent, and a refusal is final", () => {
  it("refuses a value saved after the approval", async () => {
    const saved = vault();
    const { platform, sent, approved } = world();
    const id = approved({ detail: PLAIN });
    saved.save(PLAIN);
    expect((await platform.actions.execute(id)).status).toBe("failed");
    expect(sent).toHaveLength(0);
  });

  it("refuses a retry once the value is saved", async () => {
    const saved = vault();
    const { platform, sent, approved, stored } = world([500]);
    const id = approved({ detail: PLAIN });
    await expect(platform.actions.execute(id)).rejects.toThrow("The webhook answered 500.");
    saved.save(PLAIN);
    expect((await platform.actions.execute(id)).result).toMatchObject({ heldField: "detail" });
    expect(sent).toHaveLength(1);
    expect(stored(id)).toMatchObject({ status: "failed", attempts: 2 });
  });

  it.each(["approved", "executing"])("refuses an action a restart finds %s", async (status) => {
    vault(PLAIN);
    const { platform, sent, approved, stored } = world();
    const id = approved({ title: PLAIN });
    unscoped(platform.db).run("UPDATE action_receipts SET status = ? WHERE id = ?", status, id);
    platform.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toHaveLength(0);
    expect(stored(id).status).toBe("failed");
  });

  it("never tries it again by itself, also once the value is no longer held", async () => {
    const saved = vault(PLAIN);
    const { platform, sent, approved, stored } = world();
    const id = approved({ title: PLAIN });
    const first = await platform.actions.execute(id);
    saved.save();
    expect(await platform.actions.execute(id)).toEqual(first);
    platform.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(platform.actions.pending()).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(stored(id)).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("answers an approval of a standalone action with the refusal", async () => {
    vault(PLAIN);
    const { platform, people, sent, tool } = world();
    const { id } = platform.actions.request(people.alice, "task-bot", tool.id, { title: "Send", detail: PLAIN });
    expect(await platform.decideAction(id, people.alice, true)).toMatchObject({ status: "failed", heldField: "detail" });
    expect(sent).toHaveLength(0);
  });

  it("fails a workflow's action step at once, with no retry and no value written", async () => {
    vault(PLAIN);
    const { fixture, platform, people, sent, tool, written } = world();
    fixture.publish("task-bot", (config) => { config.access.everyone = true; config.capabilities.taskExecution.toolIds = [tool.id]; }, "workflow");
    fixture.publish("boss", (config) => { config.access.everyone = true; config.capabilities.delegation.agentIds = ["task-bot"]; config.capabilities.delegation.scope = "listed"; }, "orchestrator");
    const run = platform.engine.start(people.alice, "boss", { goal: "Send", steps: [{ id: "a", agent_id: "task-bot", kind: "prepare_action", input: { tool_id: tool.id, title: "Send", detail: "", payload: { v: PLAIN } } }] });
    await fixture.until(() => platform.engine.view(run.id)!.status === "waiting_approval");
    await platform.decideAction(platform.actions.list({ status: "awaiting_approval" })[0]!.id, people.alice, true);
    await platform.engine.settled(run.id);
    expect(platform.engine.view(run.id)).toMatchObject({ status: "failed", steps: [{ status: "failed" }] });
    expect(platform.engine.checkpoints(run.id).filter(({ state }) => state === "action.retry")).toEqual([]);
    expect(sent).toHaveLength(0);
    // The step keeps what it asked for, as it did; what the server wrote about the refusal holds no value.
    expect(written()).not.toContain(PLAIN);
  });
});

describe("what a tool is configured with, and a server holding nothing", () => {
  it("signs and calls a tool whose signing secret and address hold saved values", async () => {
    const signing = "Synthetic-signing-secret-96";
    const token = "synthetic-address-token-07";
    vault(signing, token);
    const { platform, people, sent, approved } = world();
    const own = platform.actions.saveTool({ name: "Signed", kind: "webhook", url: `http://127.0.0.1:9/hook/${token}`, signingSecret: signing }, people.admin);
    const id = approved({ detail: "Synthetic" }, own.id);
    expect((await platform.actions.execute(id)).status).toBe("done");
    expect(sent).toEqual([{ url: `http://127.0.0.1:9/hook/${token}`, body: sent[0]!.body,
      headers: { "content-type": "application/json", "idempotency-key": id, "x-clinicle-signature": `sha256=${createHmac("sha256", signing).update(sent[0]!.body).digest("hex")}` } }]);
    // The same secret written into an action is the action's, and is refused.
    expect((await platform.actions.execute(approved({ title: signing }, own.id))).result).toMatchObject({ heldField: "title" });
    expect(sent).toHaveLength(1);
  });

  it.each([["no scrubber", false], ["an empty Vault", true]])("with %s, sends and records exactly what it did", async (_name, empty) => {
    if (empty) vault();
    const { platform, sent, approved, stored } = world([200, 500, 500, 500]);
    const input = { title: PLAIN, detail: AS_SENT, payload: { [QUOTED]: JSON.stringify(PHRASE), pin: Number(DIGITS) } };
    const id = approved(input);
    await platform.actions.execute(id);
    expect(sent[0]).toEqual({ url: "http://127.0.0.1:9/hook", headers: { "content-type": "application/json", "idempotency-key": id },
      body: JSON.stringify({ id, tool: "Ticketing", title: input.title, detail: input.detail, payload: input.payload, requestedBy: "alice@clinic.test" }) });
    const failing = approved(input);
    await expect(platform.actions.execute(failing)).rejects.toThrow();
    await expect(platform.actions.execute(failing)).rejects.toThrow();
    await platform.actions.execute(failing);
    expect(stored(failing)).toEqual({ status: "failed", attempts: 3, result_json: "{\"error\":\"The webhook answered 500.\"}" });
    expect(Object.keys(platform.actions.get(failing)!)).not.toContain("heldField");
    expect(platform.audit.list({ action: "action.execute", targetId: failing })).toMatchObject([{ outcome: "error", detail: { tool: expect.any(String), error: "The webhook answered 500." } }]);
    expect(Object.keys(platform.audit.list({ action: "action.execute", targetId: failing })[0]!.detail)).toEqual(["tool", "error"]);
  });
});

describe("a title or details cut through a saved value's first part, as they were asked for (DECISIONS 108, 109)", () => {
  // `request` cuts the title to 200 characters and the details to 4,000: a saved value across that cut leaves its first
  // part at the end, which the list already shows masked (readCut); the call is refused for it too.
  const CUT_VALUE = "Kq8vRheld-pass-30";
  const FIRST = CUT_VALUE.slice(0, 10);

  it.each<[string, Partial<ActionRequest>, "title" | "detail"]>([
    ["the title, cut at 200", { title: `${"t".repeat(190)}${CUT_VALUE}` }, "title"],
    ["the details, cut at 4,000", { detail: `${"d".repeat(3990)}${CUT_VALUE}` }, "detail"],
  ])("refuses it in %s, names the part, and shows the title masked", async (_name, input, field) => {
    vault(CUT_VALUE);
    const { platform, sent, approved, stored, written } = world();
    const id = approved(input);
    const words = refusal({ title: "title", detail: "details" }[field]);
    expect(await platform.actions.execute(id)).toEqual({ status: "failed", result: { error: words, heldField: field } });
    expect(sent).toHaveLength(0);
    expect(stored(id)).toMatchObject({ status: "failed", attempts: 1, result_json: JSON.stringify({ error: words, heldField: field }) });
    expect(platform.actions.get(id)).toMatchObject({ status: "failed", heldField: field, summary: field === "title" ? `${"t".repeat(190)}${HELD_SECRET_MASK}` : "Open a ticket" });
    expect(platform.audit.list({ action: "action.execute" })).toMatchObject([{ targetId: id, outcome: "denied", detail: { error: words, heldField: field } }]);
    expect(written()).not.toContain(FIRST.slice(0, 6));
  });

  it("refuses it so when this server calls the webhook for the app", async () => {
    vault(CUT_VALUE);
    const { platform, sent, approved } = world();
    const id = approved({ title: `${"t".repeat(190)}${CUT_VALUE}` });
    unscoped(platform.db).run("UPDATE action_receipts SET status = 'executing' WHERE id = ?", id);
    expect(await platform.actions.deliverExecuting(id)).toEqual({ error: refusal("title"), heldField: "title" });
    expect(sent).toHaveLength(0);
  });

  it("still refuses a value only the whole body holds, where the title was cut at 200 with no saved part there", async () => {
    vault("xq9\",\"detail\":\"zz7", CUT_VALUE);
    const { platform, sent, approved } = world();
    const id = approved({ title: `${"t".repeat(197)}xq9`, detail: "zz7 more" });
    expect(await platform.actions.execute(id)).toEqual({ status: "failed", result: { error: refusal("request"), heldField: "request" } });
    expect(sent).toHaveLength(0);
  });

  it.each<[string, Partial<ActionRequest>]>([
    ["a first part that is not at a cut", { title: `${"t".repeat(150)}${FIRST}`, detail: `${"d".repeat(3000)}${FIRST}` }],
    ["five characters at the cut", { title: `${"t".repeat(195)}${CUT_VALUE}`, detail: `${"d".repeat(3995)}${CUT_VALUE}` }],
  ])("sends %s as before", async (_name, input) => {
    vault(CUT_VALUE);
    const { platform, sent, approved } = world();
    const id = approved(input);
    expect(await platform.actions.execute(id)).toEqual({ status: "done", result: { status: 200 } });
    expect(sent).toHaveLength(1);
  });

  it("sends a title and details cut at a value's first part exactly as cut while nothing is held", async () => {
    vault();
    const { platform, sent, approved } = world();
    const id = approved({ title: `${"t".repeat(190)}${CUT_VALUE}`, detail: `${"d".repeat(3990)}${CUT_VALUE}` });
    expect(await platform.actions.execute(id)).toEqual({ status: "done", result: { status: 200 } });
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ title: `${"t".repeat(190)}${FIRST}`, detail: `${"d".repeat(3990)}${FIRST}` });
  });
});

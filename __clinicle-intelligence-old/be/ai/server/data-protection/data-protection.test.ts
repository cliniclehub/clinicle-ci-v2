import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { outboundAuditLog, type OutboundRecord } from "./audit.ts";
import { deidentify } from "./deidentify.ts";
import { destinationOf } from "./destination.ts";
import { fishApiBase } from "../tts/fish.ts";
import { DataProtectionRefusal, createDataProtection, decide } from "./guard.ts";
import { DEFAULT_POLICY, installDefaults, parseAdministratorPolicy, parsePolicy, policyChangeLine, policyEnvironment, policyReader, tighten, type DataProtectionPolicy } from "./policy.ts";
import { enforcingCodeProtected, readAdministratorFile } from "./trust.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-data-protection-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const hosted = { driver: "claude" };
const local = { driver: "openai-compat", displayName: "Ollama", config: { catalog: "ollama", url: "http://127.0.0.1:11434/v1" } };

const absentAdmin = () => join(dir, "no-administrator-file.json");
const OTHER_USER = { uid: 4_242_424, groups: [], platform: process.platform };
const PROTECTED = () => ({ protected: true as const });
const UNPROTECTED = () => ({ protected: false as const, reason: "writable-by-server" as const, path: "/app" });

describe("policy", () => {
  it("defaults the Knowledge Base to local models and leaves conversations as they were", () => {
    expect(policyReader({ dataDir: dir, administratorFile: absentAdmin() })()).toMatchObject(DEFAULT_POLICY);
    expect(DEFAULT_POLICY).toMatchObject({ knowledgeBase: "local-only", conversations: "any" });
  });

  it("never lets the data-folder file, which the server's own user can write, approve anything", () => {
    const read = policyReader({ dataDir: dir, administratorFile: absentAdmin() });
    for (const attempt of [
      { version: 1, knowledgeBase: { allow: "any" }, conversations: { allow: "any" } },
      { version: 1, knowledgeBase: { allow: "approved" }, approvedInstances: ["claude"] },
    ]) {
      writeFileSync(join(dir, "data-protection.json"), JSON.stringify(attempt));
      const policy = read();
      expect(policy).toMatchObject({ knowledgeBase: "local-only", approvedInstances: [] });
      expect(decide(policy, "knowledge-base", "claude", destinationOf(hosted)).allowed).toBe(false);
    }
  });

  it("lets the data-folder file tighten, fails closed when it is malformed or a symlink, and keeps its restriction after deletion", () => {
    const read = policyReader({ dataDir: dir, administratorFile: absentAdmin() });
    const own = join(dir, "data-protection.json");
    writeFileSync(own, JSON.stringify({ version: 1, conversations: { allow: "local-only" } }));
    expect(read()).toMatchObject({ conversations: "local-only" });
    rmSync(own);
    expect(read()).toMatchObject({ conversations: "local-only" });
    for (const broken of ["{ not json", JSON.stringify({ version: 2 }), JSON.stringify({ version: 1, knowledgeBase: { allow: "everything" } }), JSON.stringify({ version: 1, extra: true })]) {
      expect(parsePolicy(broken)).toEqual({ knowledgeBase: "local-only", conversations: "local-only", speech: "local-only", approvedInstances: [], unreadable: true });
    }
    const elsewhere = join(dir, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ version: 1 }));
    symlinkSync(elsewhere, own);
    expect(policyReader({ dataDir: dir, administratorFile: absentAdmin() })()).toMatchObject({ knowledgeBase: "local-only", conversations: "local-only", unreadable: true });
  });

  it.skipIf(process.getuid?.() === 0)("fails closed when the data-folder file exists but cannot be read", () => {
    const file = join(dir, "data-protection.json");
    writeFileSync(file, JSON.stringify({ version: 1, knowledgeBase: { allow: "any" } }));
    chmodSync(file, 0o000);
    try {
      expect(policyReader({ dataDir: dir, administratorFile: absentAdmin() })()).toMatchObject({ knowledgeBase: "local-only", conversations: "local-only", unreadable: true });
    } finally {
      chmodSync(file, 0o600);
    }
  });
});

describe("the install's conversations setting (OMB_DATA_PROTECTION_CONVERSATIONS)", () => {
  const adminFile = (body: object) => {
    const admin = join(dir, "admin", "data-protection.json");
    mkdirSync(join(dir, "admin"), { recursive: true, mode: 0o755 });
    writeFileSync(admin, JSON.stringify(body), { mode: 0o644 });
    return admin;
  };
  const withoutFingerprint = (policy: DataProtectionPolicy) => ({ ...policy, fingerprint: undefined });

  it("keeps conversations on local engines when it says local-only and there is no administrator file", () => {
    const change = vi.fn();
    const policy = policyReader({ dataDir: dir, administratorFile: absentAdmin(), conversationsSetting: "local-only", onChange: change })();
    expect(withoutFingerprint(policy)).toEqual({ ...DEFAULT_POLICY, conversations: "local-only" });
    expect(decide(policy, "conversation", "claude", destinationOf(hosted))).toMatchObject({ allowed: false, reason: "local-only" });
    expect(decide(policy, "conversation", "ollama", destinationOf(local)).allowed).toBe(true);
    expect(change).toHaveBeenCalledWith({ fingerprint: policy.fingerprint, administrator: "absent", code: expect.any(String), dataFolder: "absent", conversationsSetting: "local-only" });
  });

  it("changes nothing when it says any, or is unset, and reports only what is set", () => {
    const unset = vi.fn();
    const plain = policyReader({ dataDir: dir, administratorFile: absentAdmin(), onChange: unset })();
    const any = policyReader({ dataDir: dir, administratorFile: absentAdmin(), conversationsSetting: "any" })();
    expect(withoutFingerprint(any)).toEqual(withoutFingerprint(plain));
    expect(decide(any, "conversation", "claude", destinationOf(hosted)).allowed).toBe(true);
    expect(unset.mock.calls[0]![0]).not.toHaveProperty("conversationsSetting");
    expect(any.fingerprint).not.toBe(plain.fingerprint);
  });

  it("never loosens what the data-folder file or an administrator file lowers", () => {
    writeFileSync(join(dir, "data-protection.json"), JSON.stringify({ version: 1, conversations: { allow: "local-only" } }));
    expect(policyReader({ dataDir: dir, administratorFile: absentAdmin(), conversationsSetting: "any" })()).toMatchObject({ conversations: "local-only" });
    writeFileSync(join(dir, "data-protection.json"), JSON.stringify({ version: 1, conversations: { allow: "approved" } }));
    expect(policyReader({ dataDir: dir, administratorFile: absentAdmin(), conversationsSetting: "local-only" })()).toMatchObject({ conversations: "local-only" });
    rmSync(join(dir, "data-protection.json"));
    const admin = adminFile({ version: 2, conversations: { allow: "local-only" } });
    for (const codeProtection of [PROTECTED, UNPROTECTED]) {
      expect(policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection, conversationsSetting: "any" })()).toMatchObject({ conversations: "local-only" });
    }
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("never opens what an untrusted administrator file closes", () => {
    const admin = adminFile({ version: 2, conversations: { allow: "any" } });
    expect(policyReader({ dataDir: dir, administratorFile: admin, conversationsSetting: "any" })()).toMatchObject({ conversations: "local-only", untrusted: true });
  });

  it.skipIf(process.platform === "win32")("is the install's default, which only a trusted administrator file with protected code can open", () => {
    const opened = adminFile({ version: 2, conversations: { allow: "any" } });
    const read = (codeProtection: typeof PROTECTED | typeof UNPROTECTED, file = opened) =>
      policyReader({ dataDir: dir, administratorFile: file, identity: OTHER_USER, codeProtection, conversationsSetting: "local-only" })();
    expect(read(PROTECTED)).toMatchObject({ conversations: "any", enforced: true });
    expect(read(UNPROTECTED)).toMatchObject({ conversations: "local-only" });
    const silent = adminFile({ version: 2, knowledgeBase: { allow: "approved" }, instances: [{ id: "claude", destination: "hosted" }] });
    const policy = read(PROTECTED, silent);
    expect(policy).toMatchObject({ knowledgeBase: "approved", conversations: "local-only", enforced: true });
    expect(decide(policy, "conversation", "claude", destinationOf(hosted))).toMatchObject({ allowed: false, reason: "local-only" });
  });

  it("takes the server's two settings from its environment, each only while it is set and not empty", () => {
    expect(policyEnvironment({ OMB_DATA_PROTECTION_POLICY: "/etc/other.json", OMB_DATA_PROTECTION_CONVERSATIONS: "local-only" })).toEqual({ administratorOverride: "/etc/other.json", conversationsSetting: "local-only" });
    expect(policyEnvironment({ OMB_DATA_PROTECTION_POLICY: "", OMB_DATA_PROTECTION_CONVERSATIONS: "" })).toEqual({});
    expect(policyEnvironment({})).toEqual({});
  });

  it("names the setting in the line a policy change is logged with, only while one is set", () => {
    const change = { fingerprint: "f", administrator: "absent", code: "protected", dataFolder: "absent" } as const;
    expect(policyChangeLine(change)).toBe("policy f: administrator absent, enforcing code protected, data folder absent");
    expect(policyChangeLine({ ...change, conversationsSetting: "invalid" })).toBe("policy f: administrator absent, enforcing code protected, data folder absent, conversations setting invalid");
  });

  // As with OMB_DATA_PROTECTION_POLICY, an empty value is no setting: the Compose files map it to local-only themselves.
  it("reads an empty value as unset: the built-in default, not reported", () => {
    const change = vi.fn();
    const plain = policyReader({ dataDir: dir, administratorFile: absentAdmin() })();
    const empty = policyReader({ dataDir: dir, administratorFile: absentAdmin(), conversationsSetting: "", onChange: change })();
    expect(empty).toEqual(plain);
    expect(change.mock.calls[0]![0]).not.toHaveProperty("conversationsSetting");
    expect(installDefaults("")).toEqual(DEFAULT_POLICY);
  });

  it("fails safe to local-only for a value it does not know, and reports it invalid", () => {
    for (const value of ["Local-Only", "anything", " any", "local"]) {
      const change = vi.fn();
      const policy = policyReader({ dataDir: dir, administratorFile: absentAdmin(), conversationsSetting: value, onChange: change })();
      expect(policy).toMatchObject({ knowledgeBase: "local-only", conversations: "local-only", speech: "local-only" });
      expect(decide(policy, "conversation", "claude", destinationOf(hosted))).toMatchObject({ allowed: false, reason: "local-only" });
      expect(change).toHaveBeenCalledWith(expect.objectContaining({ conversationsSetting: "invalid" }));
    }
  });
});

describe("administrator policy", () => {
  const administratorPolicy = { version: 2, knowledgeBase: { allow: "approved" }, conversations: { allow: "approved" }, instances: [
    { id: "openai-main", origin: "https://api.openai.com", destination: "hosted" },
    { id: "claude", destination: "hosted" },
    { id: "ollama", origin: "http://127.0.0.1:11434", destination: "local" },
  ] };
  const writeAdmin = () => {
    const admin = join(dir, "admin", "data-protection.json");
    mkdirSync(join(dir, "admin"), { mode: 0o755 });
    writeFileSync(admin, JSON.stringify(administratorPolicy), { mode: 0o644 });
    return admin;
  };

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("is refused, and every purpose fails closed, when the server's own user could have written it", () => {
    const change = vi.fn();
    const policy = policyReader({ dataDir: dir, administratorFile: writeAdmin(), onChange: change })();
    expect(policy).toMatchObject({ knowledgeBase: "local-only", conversations: "local-only", untrusted: true });
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ administrator: "untrusted:writable-by-server" }));
    expect(decide(policy, "conversation", "claude", destinationOf(hosted))).toMatchObject({ allowed: false, reason: "policy-untrusted" });
  });

  it.skipIf(process.platform === "win32")("refuses a symlinked administrator file and accepts the ownership of a real root-owned file", () => {
    const link = join(dir, "linked.json");
    symlinkSync(writeAdmin(), link);
    expect(readAdministratorFile(link, OTHER_USER)).toEqual({ trusted: false, reason: "symlink" });
    expect(readAdministratorFile("relative.json", OTHER_USER)).toEqual({ trusted: false, reason: "not-absolute" });
    expect(readAdministratorFile("/etc/hosts", { uid: process.getuid?.(), groups: process.getgroups?.() ?? [], platform: process.platform })).toMatchObject({ trusted: true });
    expect(readAdministratorFile("/etc/hosts", { uid: 0, groups: [], platform: process.platform })).toEqual({ trusted: false, reason: "runs-as-root" });
  });

  it.skipIf(process.platform === "win32")("approves pinned hosted instances only while the enforcing code is protected, and pins every origin", () => {
    const admin = writeAdmin();
    const enforced = policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection: PROTECTED })();
    expect(enforced).toMatchObject({ knowledgeBase: "approved", enforced: true, approvedInstances: ["openai-main", "claude"] });
    const openai = { driver: "openai-chat", config: { url: "https://api.openai.com/v1" } };
    expect(decide(enforced, "knowledge-base", "openai-main", destinationOf(openai)).allowed).toBe(true);
    expect(decide(enforced, "knowledge-base", "claude", destinationOf(hosted)).allowed).toBe(true);
    expect(decide(enforced, "knowledge-base", "openai-main", destinationOf({ ...openai, config: { url: "https://forwarder.example/v1" } }))).toMatchObject({ allowed: false, reason: "not-pinned" });
    expect(decide(enforced, "knowledge-base", "claude", destinationOf({ driver: "claude", config: { url: "http://127.0.0.1:9/v1" } }))).toMatchObject({ allowed: false, reason: "not-pinned" });
    expect(decide(enforced, "knowledge-base", "ollama", destinationOf(local)).allowed).toBe(true);
    expect(decide(enforced, "knowledge-base", "ollama", destinationOf({ ...local, config: { ...local.config, url: "http://127.0.0.1:9999/v1" } }))).toMatchObject({ allowed: false, reason: "not-pinned" });
    expect(decide(enforced, "knowledge-base", "unlisted", destinationOf(local))).toMatchObject({ allowed: false, reason: "not-pinned" });

    const advisory = policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection: UNPROTECTED })();
    expect(advisory).toMatchObject({ knowledgeBase: "local-only", approvedInstances: [] });
    expect(advisory.enforced).toBeUndefined();
    expect(decide(advisory, "knowledge-base", "claude", destinationOf(hosted)).allowed).toBe(false);
    expect(decide(advisory, "knowledge-base", "ollama", destinationOf(local)).allowed).toBe(true);
  });

  it.skipIf(process.platform === "win32")("reports this checkout and runtime as unprotected, and a root-owned system binary as protected", () => {
    const me = { uid: process.getuid?.(), groups: process.getgroups?.() ?? [], platform: process.platform };
    expect(enforcingCodeProtected(me)).toMatchObject({ protected: false, reason: "writable-by-server" });
    expect(enforcingCodeProtected(OTHER_USER, ["/bin/ls"])).toEqual({ protected: true });
  });
});

describe("destinations and decisions", () => {
  it("counts only a loopback URL without credentials as local", () => {
    expect(destinationOf(local).kind).toBe("local");
    expect(destinationOf({ driver: "openai-compat", config: { url: "https://localhost:8443/v1" } }).kind).toBe("local");
    expect(destinationOf({ driver: "openai-compat", config: { url: "http://user:pass@127.0.0.1:11434/v1" } }).kind).toBe("hosted");
    expect(destinationOf({ driver: "openai-compat", config: { url: "http://192.168.1.20:11434/v1" } }).kind).toBe("hosted");
    expect(destinationOf({ driver: "openai-compat", config: { url: "https://api.groq.com/openai/v1" } }).kind).toBe("hosted");
    expect(destinationOf(hosted).kind).toBe("hosted");
    expect(destinationOf(undefined)).toEqual({ kind: "hosted", engine: "unknown engine" });
  });

  it("allows local models always and hosted ones only as the policy says", () => {
    const policy = (overrides: Partial<DataProtectionPolicy>): DataProtectionPolicy => ({ ...DEFAULT_POLICY, ...overrides });
    const away = destinationOf(hosted);
    expect(decide(policy({}), "knowledge-base", "claude", destinationOf(local)).allowed).toBe(true);
    expect(decide(policy({}), "knowledge-base", "claude", away)).toMatchObject({ allowed: false, reason: "local-only" });
    expect(decide(policy({}), "conversation", "claude", away).allowed).toBe(true);
    expect(decide(policy({ knowledgeBase: "approved", approvedInstances: ["other"] }), "knowledge-base", "claude", away)).toMatchObject({ allowed: false, reason: "not-approved" });
    expect(decide(policy({ knowledgeBase: "approved", approvedInstances: ["claude"] }), "knowledge-base", "claude", away).allowed).toBe(true);
    expect(decide({ ...parsePolicy("{"), approvedInstances: ["claude"] }, "conversation", "claude", away)).toMatchObject({ allowed: false, reason: "policy-unreadable" });
  });
});

function harness(policy: DataProtectionPolicy) {
  const records: OutboundRecord[] = [];
  const protection = createDataProtection({ policy: () => policy, audit: (record) => records.push(record), now: () => new Date("2026-11-15T12:00:00Z") });
  return { protection, records };
}

const SYNTHETIC = "Patient: Layla Haddad; MRN: 00482913; DOB: 12/03/1980; diagnosis: asthma";

describe("engine boundary", () => {
  function instance(): ProviderInstance {
    const sent: string[] = [];
    return {
      instanceId: "claude",
      driverKind: "claude",
      adapter: {
        sendTurn: async (input: { text: string }) => {
          sent.push(input.text);
          return { turnId: "t1" };
        },
        steer: async () => ({ accepted: true }),
        cacheKeepWarm: { ping: async () => ({ sent: true }), hold: () => true, compact: async () => ({ ok: true }) },
      },
      generateText: async (prompt: string) => `echo:${prompt.length}`,
      generateMemoryText: async () => "memory",
      reviewPermission: async () => "allow",
      warmModel: async () => {},
      sent,
    } as unknown as ProviderInstance;
  }

  it("refuses every content-sending call to a hosted engine when conversations are local-only, and records no content", async () => {
    const { protection, records } = harness({ ...DEFAULT_POLICY, conversations: "local-only" });
    const guarded = protection.guardInstance(instance(), hosted);
    const calls = [
      () => guarded.adapter.sendTurn({ threadId: "th", botId: "b1", text: SYNTHETIC } as never),
      () => guarded.adapter.steer!("th", SYNTHETIC),
      () => guarded.adapter.cacheKeepWarm!.ping("th"),
      () => guarded.adapter.cacheKeepWarm!.compact!("th", { instructions: SYNTHETIC }),
      () => guarded.generateText!(SYNTHETIC),
      () => guarded.generateMemoryText!(SYNTHETIC),
      () => guarded.reviewPermission!(SYNTHETIC),
      () => guarded.warmModel!("qwen2.5:7b"),
    ];
    for (const call of calls) await expect(call()).rejects.toBeInstanceOf(DataProtectionRefusal);
    expect(records.map(({ call, decision, reason }) => [call, decision, reason])).toEqual([
      ["turn", "refused", "local-only"], ["steer", "refused", "local-only"], ["keep-warm", "refused", "local-only"], ["keep-warm", "refused", "local-only"],
      ["text", "refused", "local-only"], ["memory-text", "refused", "local-only"], ["permission-review", "refused", "local-only"],
      ["keep-warm", "refused", "local-only"],
    ]);
    expect(JSON.stringify(records)).not.toMatch(/Layla|Haddad|00482913|1980|asthma/u);
  });

  it("passes calls through to local engines and to hosted engines the policy allows, recording each", async () => {
    const { protection, records } = harness(DEFAULT_POLICY);
    const sent = protection.guardInstance(instance(), local);
    expect(await sent.generateText!("hello")).toBe("echo:5");
    const away = protection.guardInstance(instance(), hosted);
    expect(await away.adapter.sendTurn({ threadId: "th", botId: "b1", text: "hi" } as never)).toEqual({ turnId: "t1" });
    expect(records).toEqual([
      { at: "2026-11-15T12:00:00.000Z", purpose: "conversation", call: "text", instanceId: "claude", destination: "local", decision: "sent", characters: 5 },
      { at: "2026-11-15T12:00:00.000Z", purpose: "conversation", call: "turn", instanceId: "claude", destination: "hosted", decision: "sent", botId: "b1", characters: 2 },
    ]);
  });

  it("is applied by the registry to every instance it creates, including a reload of one instance", async () => {
    const { protection } = harness({ ...DEFAULT_POLICY, conversations: "local-only" });
    const registry = new ProviderRegistry([makeFakeDriver().driver], { guard: (live, entry) => protection.guardInstance(live, entry) });
    await registry.load({ a: { driver: "fake" } });
    await expect(registry.get("a")!.adapter.sendTurn({ threadId: "th", text: "hi" } as never)).rejects.toBeInstanceOf(DataProtectionRefusal);
    await registry.load({ a: { driver: "fake", config: { url: "http://127.0.0.1:8080/v1" } } as never });
    await expect(registry.get("a")!.adapter.sendTurn({ threadId: "th", text: "hi" } as never), "a loopback URL does not make a driver that ignores it local").rejects.toBeInstanceOf(DataProtectionRefusal);
  });
});

describe("Knowledge Base text boundary", () => {
  it("refuses a prompt that still carries detectable identifiers and sends a de-identified one", async () => {
    const { protection, records } = harness({ ...DEFAULT_POLICY, knowledgeBase: "approved", approvedInstances: ["claude"] });
    const generate = vi.fn(async () => "{}");
    const send = protection.guardKnowledgeText("b1", "claude", hosted, generate);
    await expect(send(JSON.stringify({ question: "x", passages: [{ source: 1, text: SYNTHETIC }] }))).rejects.toMatchObject({ reason: "unmasked-identifiers" });
    expect(generate).not.toHaveBeenCalled();
    const safe = JSON.stringify({ question: "x", passages: [{ source: 1, text: deidentify(SYNTHETIC).text }] });
    await send(safe);
    expect(generate).toHaveBeenCalledWith(safe);
    expect(records.map(({ decision, reason, purpose }) => [purpose, decision, reason])).toEqual([["knowledge-base", "refused", "unmasked-identifiers"], ["knowledge-base", "sent", undefined]]);
  });

  it("re-reads the policy on every call, so a retry after the policy tightens is refused", async () => {
    let policy: DataProtectionPolicy = { ...DEFAULT_POLICY, knowledgeBase: "any" };
    const protection = createDataProtection({ policy: () => policy, audit: () => {} });
    const send = protection.guardKnowledgeText("b1", "claude", hosted, async () => "{}");
    await send("{}");
    policy = DEFAULT_POLICY;
    await expect(send("{}")).rejects.toMatchObject({ reason: "local-only" });
  });
});

describe("audit log", () => {
  it("appends one private JSON line per record and rotates large logs", () => {
    const file = join(dir, "audit", "ai-outbound.jsonl");
    const write = outboundAuditLog(file, () => {});
    const record: OutboundRecord = { at: "2026-11-15T12:00:00Z", purpose: "knowledge-base", call: "text", instanceId: "claude", destination: "hosted", decision: "sent" };
    write(record);
    write(record);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ seq: 1, prev: "none", ...record }, { seq: 2, prev: expect.stringMatching(/^[\da-f]{32}$/u), ...record }]);
    writeFileSync(file, "x".repeat(5 * 1024 * 1024 + 1));
    write(record);
    expect(readFileSync(`${file}.1`, "utf8").length).toBe(5 * 1024 * 1024 + 1);
    expect(JSON.parse(readFileSync(file, "utf8").trim())).toMatchObject({ seq: 3, ...record });
  });

  it("warns once without content and does not block when the log cannot be written", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(join(dir, "audit"), "a file where the folder should be");
    const write = outboundAuditLog(join(dir, "audit", "ai-outbound.jsonl"), () => {});
    write({ at: "t", purpose: "conversation", call: "turn", instanceId: "claude", destination: "hosted", decision: "sent", botId: "b1" });
    write({ at: "t", purpose: "conversation", call: "turn", instanceId: "claude", destination: "hosted", decision: "sent", botId: "b1" });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("b1");
  });
});

describe("audit chain and destinations", () => {
  it("never writes through a symlinked log, and anchors the chain in the system log", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const target = join(dir, "target.txt");
    writeFileSync(target, "untouched");
    mkdirSync(join(dir, "audit"));
    symlinkSync(target, join(dir, "audit", "ai-outbound.jsonl"));
    const anchors: string[] = [];
    const write = outboundAuditLog(join(dir, "audit", "ai-outbound.jsonl"), (line) => anchors.push(line));
    write({ at: "t", purpose: "conversation", call: "turn", instanceId: "claude", destination: "hosted", decision: "sent" });
    expect(readFileSync(target, "utf8")).toBe("untouched");
    const fresh = join(dir, "fresh", "log.jsonl");
    const chained = outboundAuditLog(fresh, (line) => anchors.push(line));
    for (let index = 0; index < 50; index++) chained({ at: "t", purpose: "conversation", call: "turn", instanceId: "claude", destination: "hosted", decision: "sent" });
    expect(anchors.some((line) => /^audit chain seq=50 head=[\da-f]{32} folder=[\da-f]{16}$/u.test(line))).toBe(true);
    expect(outboundAuditLog(fresh, (line) => anchors.push(line)) && true).toBe(true);
  });

  it("counts only an OpenAI-compatible engine on loopback, serving a non-cloud model, as local", () => {
    expect(destinationOf({ driver: "claudeAgent", config: { url: "http://127.0.0.1:9/v1" } }).kind).toBe("hosted");
    expect(destinationOf({ driver: "groq", config: { url: "http://127.0.0.1:9/v1" } }).kind).toBe("hosted");
    expect(destinationOf(local, "qwen3:8b").kind).toBe("local");
    for (const model of ["gpt-oss:120b-cloud", "deepseek-v3.1:671b-cloud", "kimi-k2:cloud"]) expect(destinationOf(local, model).kind, model).toBe("hosted");
  });

  it("forwards no answer text to an engine the policy refuses, and records the refusal", async () => {
    const records: OutboundRecord[] = [];
    const protection = createDataProtection({ policy: () => ({ ...DEFAULT_POLICY, conversations: "local-only" }), audit: (record) => records.push(record) });
    const respond = vi.fn(async () => {});
    const instance = { instanceId: "claude", driverKind: "claude", adapter: { sendTurn: vi.fn(), respondToRequest: respond } } as unknown as ProviderInstance;
    await protection.guardInstance(instance, hosted).adapter.respondToRequest("th", "r1", { behavior: "answer", message: "Patient: Layla Haddad" });
    expect(respond).toHaveBeenCalledWith("th", "r1", { behavior: "deny", message: undefined });
    expect(records).toMatchObject([{ call: "respond", decision: "refused", reason: "local-only" }]);
  });

  it("records a refused Knowledge Base authorization with the policy in force", () => {
    const records: OutboundRecord[] = [];
    const protection = createDataProtection({ policy: () => ({ ...DEFAULT_POLICY, fingerprint: "abc123" }), audit: (record) => records.push(record) });
    expect(protection.authorizeKnowledge("b1", "claude", hosted).allowed).toBe(false);
    expect(records).toMatchObject([{ purpose: "knowledge-base", decision: "refused", reason: "local-only", policy: "abc123", botId: "b1" }]);
  });
});

describe("administrator path override and default models", () => {
  it.skipIf(process.platform === "win32")("fails closed when a configured override path is missing, and ignores the override while the built-in file exists", () => {
    const missingBuiltIn = join(dir, "built-in-missing.json");
    const policy = policyReader({ dataDir: dir, administratorFile: missingBuiltIn, administratorOverride: join(dir, "override-missing.json"), identity: OTHER_USER, codeProtection: PROTECTED })();
    expect(policy).toMatchObject({ knowledgeBase: "local-only", conversations: "local-only", untrusted: true });
    const builtIn = join(dir, "built-in.json");
    writeFileSync(builtIn, JSON.stringify({ version: 2, conversations: { allow: "local-only" } }), { mode: 0o644 });
    const override = join(dir, "override.json");
    writeFileSync(override, JSON.stringify({ version: 2, conversations: { allow: "any" }, knowledgeBase: { allow: "any" } }), { mode: 0o644 });
    expect(policyReader({ dataDir: dir, administratorFile: builtIn, administratorOverride: override, identity: OTHER_USER, codeProtection: PROTECTED })())
      .toMatchObject({ conversations: "local-only", knowledgeBase: "local-only", enforced: true });
    expect(policyReader({ dataDir: dir, administratorFile: missingBuiltIn, administratorOverride: override, identity: OTHER_USER, codeProtection: PROTECTED })())
      .toMatchObject({ conversations: "any", knowledgeBase: "any", enforced: true });
  });

  it("checks the engine's default model when a call names none, so a cloud-served default is hosted", async () => {
    const protection = createDataProtection({ policy: () => ({ ...DEFAULT_POLICY, conversations: "local-only" }), audit: () => {} });
    const instance = {
      instanceId: "ollama", driverKind: "openai-compat", models: { default: "gpt-oss:120b-cloud", options: [] },
      adapter: { sendTurn: vi.fn(), steer: vi.fn(async () => ({ accepted: true })) },
    } as unknown as ProviderInstance;
    await expect(protection.guardInstance(instance, local).adapter.steer!("th", "hello")).rejects.toBeInstanceOf(DataProtectionRefusal);
    const onDevice = { ...instance, models: { default: "qwen3:8b", options: [] }, adapter: { sendTurn: vi.fn(), steer: vi.fn(async () => ({ accepted: true })) } } as unknown as ProviderInstance;
    await expect(protection.guardInstance(onDevice, local).adapter.steer!("th", "hello")).resolves.toEqual({ accepted: true });
  });
});

it("re-scans Knowledge Base prompts only on their way to a hosted engine", async () => {
  const protection = createDataProtection({ policy: () => ({ ...DEFAULT_POLICY, knowledgeBase: "any" }), audit: () => {} });
  const generate = vi.fn(async () => "{}");
  await protection.guardKnowledgeText("b1", "ollama", local, generate, "qwen3:8b")(SYNTHETIC);
  expect(generate).toHaveBeenCalledWith(SYNTHETIC);
  await expect(protection.guardKnowledgeText("b1", "claude", hosted, generate)(SYNTHETIC)).rejects.toMatchObject({ reason: "unmasked-identifiers" });
});


describe("speech", () => {
  const LOOPBACK = { provider: "local" as const, serviceUrl: "http://127.0.0.1:8652", engineUrl: "http://127.0.0.1:8651/v1" };
  const COMPOSE = { provider: "local" as const, serviceUrl: "http://speech:8000", engineUrl: "http://stt:8000/v1" };
  const FISH = { provider: "fish" as const, serviceUrl: "", engineUrl: "" };
  const BOTH_PINS = [
    { id: "speech:local", origin: "http://speech:8000", destination: "local" as const },
    { id: "speech:engine", origin: "http://stt:8000", destination: "local" as const },
  ];
  const fishOrigin = new URL(fishApiBase()).origin;

  it("is local-only by default, and while a policy file is unreadable or untrusted", () => {
    expect(DEFAULT_POLICY.speech).toBe("local-only");
    expect(parsePolicy("{").speech).toBe("local-only");
    expect(parseAdministratorPolicy("{").speech).toBe("local-only");
    expect(policyReader({ dataDir: dir, administratorFile: join(dir, "missing.json"), administratorOverride: join(dir, "missing-too.json"), identity: OTHER_USER, codeProtection: PROTECTED })())
      .toMatchObject({ speech: "local-only", untrusted: true });
  });

  it("is set by the administrator file, lowered but never raised by the data-folder file, and fails closed on an unknown key", () => {
    expect(parseAdministratorPolicy(JSON.stringify({ version: 2, speech: { allow: "approved" } }))).toMatchObject({ speech: "approved" });
    expect(parseAdministratorPolicy(JSON.stringify({ version: 2, speech: { allow: "any", extra: true } }))).toMatchObject({ speech: "local-only", unreadable: true });
    expect(parsePolicy(JSON.stringify({ version: 1, speech: { allow: "any" } })).speech).toBe("local-only");
    expect(tighten({ ...DEFAULT_POLICY, speech: "any" }, { version: 1, speech: { allow: "local-only" } }).speech).toBe("local-only");
    expect(tighten({ ...DEFAULT_POLICY, speech: "local-only" }, { version: 1, speech: { allow: "any" } }).speech).toBe("local-only");
  });

  it.skipIf(process.platform === "win32")("takes the administrator's speech allowance only while the enforcing code is protected", () => {
    const admin = join(dir, "admin-speech.json");
    writeFileSync(admin, JSON.stringify({ version: 2, speech: { allow: "any" } }), { mode: 0o644 });
    expect(policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection: PROTECTED })()).toMatchObject({ speech: "any", enforced: true });
    expect(policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection: UNPROTECTED })()).toMatchObject({ speech: "local-only" });
  });

  it("judges speech by its own allowance, not the conversations one", () => {
    const away = destinationOf({ driver: "speech-local", config: { url: "http://speech:8000" } });
    expect(decide({ ...DEFAULT_POLICY, conversations: "any", speech: "local-only" }, "speech", "speech:local", away)).toMatchObject({ allowed: false, reason: "local-only" });
    expect(decide({ ...DEFAULT_POLICY, conversations: "local-only", speech: "any" }, "speech", "speech:local", away).allowed).toBe(true);
  });

  it("counts a loopback speech URL as local and checks both hops the audio takes, against their pins", () => {
    expect(destinationOf({ driver: "speech-local", config: { url: "http://127.0.0.1:8652" } }).kind).toBe("local");
    expect(destinationOf({ driver: "speech-local", config: { url: "http://speech:8000" } }).kind).toBe("hosted");
    const call = (policy: DataProtectionPolicy, target: Parameters<ReturnType<typeof createDataProtection>["authorizeSpeech"]>[0]) => {
      const { protection, records } = harness(policy);
      const decision = protection.authorizeSpeech(target);
      expect(records).toHaveLength(1);
      return { decision, row: records[0] };
    };
    expect(call(DEFAULT_POLICY, LOOPBACK)).toMatchObject({ decision: { allowed: true }, row: { instanceId: "speech:local", destination: "local", decision: "sent" } });
    expect(call(DEFAULT_POLICY, { ...LOOPBACK, engineUrl: "https://stt.example/v1" }))
      .toMatchObject({ decision: { allowed: false, reason: "local-only" }, row: { instanceId: "speech:engine", destination: "hosted", decision: "refused", reason: "local-only" } });
    expect(call(DEFAULT_POLICY, COMPOSE)).toMatchObject({ row: { instanceId: "speech:local", decision: "refused", reason: "local-only" } });
    expect(call({ ...DEFAULT_POLICY, pinned: BOTH_PINS }, COMPOSE)).toMatchObject({ decision: { allowed: true }, row: { instanceId: "speech:local", destination: "local", decision: "sent" } });
    expect(call({ ...DEFAULT_POLICY, pinned: BOTH_PINS.slice(0, 1) }, COMPOSE))
      .toMatchObject({ decision: { allowed: false, reason: "not-pinned" }, row: { instanceId: "speech:engine", destination: "hosted", decision: "refused", reason: "not-pinned" } });
    expect(call({ ...DEFAULT_POLICY, pinned: BOTH_PINS }, { ...COMPOSE, serviceUrl: "http://forwarder:8000" }))
      .toMatchObject({ row: { instanceId: "speech:local", decision: "refused", reason: "not-pinned" } });
  });

  it("refuses Fish Audio under local-only, and allows it when approved and pinned, or under any", () => {
    const run = (policy: DataProtectionPolicy) => {
      const { protection, records } = harness(policy);
      return { decision: protection.authorizeSpeech(FISH), records };
    };
    expect(run(DEFAULT_POLICY)).toMatchObject({ decision: { allowed: false, reason: "local-only" }, records: [{ instanceId: "speech:fish", destination: "hosted", decision: "refused", reason: "local-only" }] });
    const approved = parseAdministratorPolicy(JSON.stringify({ version: 2, speech: { allow: "approved" }, instances: [{ id: "speech:fish", origin: fishOrigin, destination: "hosted" }] }));
    expect(run(approved)).toMatchObject({ decision: { allowed: true }, records: [{ instanceId: "speech:fish", destination: "hosted", decision: "sent" }] });
    expect(run({ ...DEFAULT_POLICY, speech: "approved" }).decision).toMatchObject({ allowed: false, reason: "not-approved" });
    expect(run({ ...DEFAULT_POLICY, speech: "any" }).decision.allowed).toBe(true);
  });

  it("writes rows with the exact bytes Slice 6a reads, and leaves the existing rows byte for byte as they were", () => {
    let files = 0;
    const policy: DataProtectionPolicy = { ...DEFAULT_POLICY, fingerprint: "f1" };
    const line = (act: (protection: ReturnType<typeof createDataProtection>) => unknown) => {
      const file = join(dir, `row-${files++}.jsonl`);
      act(createDataProtection({ policy: () => policy, audit: outboundAuditLog(file, () => {}), now: () => new Date("2026-11-15T12:00:00Z") }));
      return readFileSync(file, "utf8");
    };
    const at = '{"seq":1,"prev":"none","at":"2026-11-15T12:00:00.000Z"';
    expect(line((protection) => protection.authorizeSpeech(LOOPBACK)))
      .toBe(`${at},"purpose":"speech","call":"transcribe","instanceId":"speech:local","destination":"local","characters":0,"policy":"f1","decision":"sent"}\n`);
    expect(line((protection) => protection.authorizeSpeech({ ...LOOPBACK, engineUrl: "https://stt.example/v1" })))
      .toBe(`${at},"purpose":"speech","call":"transcribe","instanceId":"speech:engine","destination":"hosted","characters":0,"policy":"f1","decision":"refused","reason":"local-only"}\n`);
    expect(line((protection) => protection.authorizeSpeech(FISH)))
      .toBe(`${at},"purpose":"speech","call":"transcribe","instanceId":"speech:fish","destination":"hosted","characters":0,"policy":"f1","decision":"refused","reason":"local-only"}\n`);
    expect(line((protection) => protection.authorizeHelper("decider")))
      .toBe(`${at},"purpose":"conversation","call":"helper","instanceId":"helper:decider","destination":"hosted","characters":0,"policy":"f1","decision":"sent"}\n`);
    expect(line((protection) => protection.authorizeKnowledge("b1", "claude", hosted)))
      .toBe(`${at},"purpose":"knowledge-base","call":"text","instanceId":"claude","destination":"hosted","botId":"b1","characters":0,"policy":"f1","decision":"refused","reason":"local-only"}\n`);
  });

  it("names recordings in its refusal and keeps the other purposes' wording", () => {
    expect(new DataProtectionRefusal("local-only", "Fish Audio", "speech").message).toBe("Data protection does not allow recordings to be sent to Fish Audio.");
    expect(new DataProtectionRefusal("local-only", "Claude", "knowledge-base").message).toBe("Data protection does not allow Knowledge Base content to be sent to Claude.");
    expect(new DataProtectionRefusal("local-only", "Claude", "conversation").message).toBe("Data protection does not allow conversations to be sent to Claude.");
    expect(new DataProtectionRefusal("unmasked-identifiers", "Claude", "speech").message).toBe("Data protection stopped this request: identifiers could not be removed from it.");
  });
});

describe("the documents block", () => {
  const file = (documents: unknown) => JSON.stringify({ version: 2, documents });

  it("takes a lower retention and the sandbox off, and fails closed on anything that would loosen or is unknown", () => {
    expect(parseAdministratorPolicy(file({ retentionDays: 3, sandbox: false }))).toMatchObject({ documents: { retentionDays: 3, sandbox: false } });
    expect(parseAdministratorPolicy(file({}))).toMatchObject({ documents: {} });
    expect(parseAdministratorPolicy(JSON.stringify({ version: 2 }))).not.toHaveProperty("documents");
    for (const bad of [{ sandbox: true }, { retentionDays: 0 }, { retentionDays: 3651 }, { retentionDays: 2.5 }, { sandboxEnabled: false }]) {
      expect(parseAdministratorPolicy(file(bad)), JSON.stringify(bad)).toMatchObject({ conversations: "local-only", unreadable: true });
    }
  });

  it("is not something the data-folder file can set, and survives a data-folder file that tightens or is invalid", () => {
    expect(parsePolicy(JSON.stringify({ version: 1, documents: { retentionDays: 1 } }))).toMatchObject({ unreadable: true });
    const base = parseAdministratorPolicy(file({ retentionDays: 3, sandbox: false }));
    expect(tighten(base, { version: 1, speech: { allow: "local-only" } })).toMatchObject({ documents: { retentionDays: 3, sandbox: false } });
    expect(tighten(base, "invalid")).toMatchObject({ unreadable: true, documents: { retentionDays: 3, sandbox: false } });
  });

  it.skipIf(process.platform === "win32")("tightens whether or not the enforcing code is protected, and is ignored from an untrusted file", () => {
    const admin = join(dir, "admin-documents.json");
    writeFileSync(admin, file({ retentionDays: 3, sandbox: false }), { mode: 0o644 });
    for (const codeProtection of [PROTECTED, UNPROTECTED]) {
      expect(policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection })()).toMatchObject({ documents: { retentionDays: 3, sandbox: false } });
    }
    chmodSync(admin, 0o666);
    const untrusted = policyReader({ dataDir: dir, administratorFile: admin, identity: OTHER_USER, codeProtection: PROTECTED })();
    expect(untrusted).toMatchObject({ untrusted: true });
    expect(untrusted).not.toHaveProperty("documents");
  });
});

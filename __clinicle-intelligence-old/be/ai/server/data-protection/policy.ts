import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { showRead, type KeptRestriction, type OwnFileRead } from "./policy-shadow.ts";
import { enforcingCodeProtected, readAdministratorFile, serverIdentity, type CodeProtection, type TrustEnvironment, type Untrusted } from "./trust.ts";

export type Allowance = "any" | "local-only" | "approved";
export type Purpose = "knowledge-base" | "conversation" | "speech";

export interface PinnedInstance {
  id: string;
  /** The origin of the instance's configured URL; absent for an engine that has none (a CLI's own sign-in). */
  origin?: string;
  destination: "local" | "hosted";
}

export interface DataProtectionPolicy {
  knowledgeBase: Allowance;
  conversations: Allowance;
  speech: Allowance;
  approvedInstances: readonly string[];
  /** The administrator file's documents block: it can only shorten the retention or switch the sandbox off. */
  documents?: DocumentsRestriction;
  /** Present while an administrator policy is in force: only these instances, at these origins, are recognised. */
  pinned?: readonly PinnedInstance[];
  /** A policy file exists but cannot be used; every purpose is then local-only. */
  unreadable?: true;
  /** The administrator file exists but the server's own user could have written it; every purpose is then local-only. */
  untrusted?: true;
  /** True only when a trusted administrator file is in force and the enforcing code is out of the server user's reach. */
  enforced?: boolean;
  fingerprint?: string;
}

export interface DocumentsRestriction {
  retentionDays?: number;
  sandbox?: false;
}

/**
 * The administrator's policy: `/etc/clinicle-intelligence/data-protection.json` unless `OMB_DATA_PROTECTION_POLICY`
 * names another absolute path. It is used only when the server's own OS user cannot write it or any folder above it.
 * `instances` pins each engine instance (a `config.json` `instances` key) to the origin of its URL and says whether that
 * origin is on this computer; "approved" allows the pinned hosted ones. `documents` can only tighten config.json.
 */
const administratorFile = z.object({
  version: z.literal(2),
  knowledgeBase: z.object({ allow: z.enum(["any", "local-only", "approved"]) }).strict().optional(),
  conversations: z.object({ allow: z.enum(["any", "local-only", "approved"]) }).strict().optional(),
  speech: z.object({ allow: z.enum(["any", "local-only", "approved"]) }).strict().optional(),
  instances: z.array(z.object({
    id: z.string().min(1).max(128),
    origin: z.string().max(300).refine((origin) => {
      try {
        return new URL(origin).origin === origin;
      } catch {
        return false;
      }
    }).optional(),
    destination: z.enum(["local", "hosted"]),
  }).strict()).max(200).optional(),
  documents: z.object({ retentionDays: z.number().int().min(1).max(3650).optional(), sandbox: z.literal(false).optional() }).strict().optional(),
}).strict();

/**
 * `<data dir>/data-protection.json`: an optional, extra restriction anyone on this computer's account can write. It can
 * lower an allowance or narrow `approvedInstances`; it can never approve anything.
 */
const dataFolderFile = z.object({
  version: z.literal(1),
  knowledgeBase: z.object({ allow: z.enum(["any", "local-only", "approved"]) }).strict().optional(),
  conversations: z.object({ allow: z.enum(["any", "local-only", "approved"]) }).strict().optional(),
  speech: z.object({ allow: z.enum(["any", "local-only", "approved"]) }).strict().optional(),
  approvedInstances: z.array(z.string().min(1).max(128)).max(200).optional(),
}).strict();

export const DEFAULT_POLICY: DataProtectionPolicy = { knowledgeBase: "local-only", conversations: "any", speech: "local-only", approvedInstances: [] };
const UNREADABLE_POLICY: DataProtectionPolicy = { knowledgeBase: "local-only", conversations: "local-only", speech: "local-only", approvedInstances: [], unreadable: true };
const UNTRUSTED_POLICY: DataProtectionPolicy = { knowledgeBase: "local-only", conversations: "local-only", speech: "local-only", approvedInstances: [], untrusted: true };

export const POLICY_FILE = "data-protection.json";
export const ADMINISTRATOR_POLICY_FILE = "/etc/clinicle-intelligence/data-protection.json";

const RANK: Record<Allowance, number> = { "local-only": 0, approved: 1, any: 2 };
const lower = (left: Allowance, right: Allowance | undefined): Allowance => right && RANK[right] < RANK[left] ? right : left;

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** `defaults` is the install's default policy (installDefaults); an allowance the file leaves out is that default's. */
export function parseAdministratorPolicy(body: string, defaults: DataProtectionPolicy = DEFAULT_POLICY): DataProtectionPolicy {
  const parsed = administratorFile.safeParse(parseJson(body));
  if (!parsed.success) return UNREADABLE_POLICY;
  const pinned = parsed.data.instances ?? [];
  return {
    knowledgeBase: parsed.data.knowledgeBase?.allow ?? defaults.knowledgeBase,
    conversations: parsed.data.conversations?.allow ?? defaults.conversations,
    speech: parsed.data.speech?.allow ?? defaults.speech,
    approvedInstances: pinned.filter(({ destination }) => destination === "hosted").map(({ id }) => id),
    pinned,
    ...(parsed.data.documents ? { documents: parsed.data.documents } : {}),
  };
}

type Restriction = z.infer<typeof dataFolderFile> | "invalid";

function parseRestriction(body: string): Restriction {
  const parsed = dataFolderFile.safeParse(parseJson(body));
  return parsed.success ? parsed.data : "invalid";
}

export function tighten(base: DataProtectionPolicy, restriction: Restriction | null): DataProtectionPolicy {
  if (!restriction) return base;
  if (restriction === "invalid") return { ...UNREADABLE_POLICY, ...(base.pinned ? { pinned: base.pinned } : {}), ...(base.documents ? { documents: base.documents } : {}) };
  return {
    ...base,
    knowledgeBase: lower(base.knowledgeBase, restriction.knowledgeBase?.allow),
    conversations: lower(base.conversations, restriction.conversations?.allow),
    speech: lower(base.speech, restriction.speech?.allow),
    approvedInstances: restriction.approvedInstances ? base.approvedInstances.filter((id) => restriction.approvedInstances!.includes(id)) : base.approvedInstances,
  };
}

export function parsePolicy(body: string): DataProtectionPolicy {
  return tighten(DEFAULT_POLICY, parseRestriction(body));
}

function readOwnFile(path: string): OwnFileRead {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unusable" };
  }
  try {
    return fstatSync(fd).isFile() ? { state: "read", content: readFileSync(fd, "utf8") } : { state: "unusable" };
  } catch {
    return { state: "unusable" };
  } finally {
    closeSync(fd);
  }
}

export interface PolicyChange {
  fingerprint: string;
  administrator: "absent" | "trusted" | "invalid" | `untrusted:${Untrusted}`;
  code: "protected" | `unprotected:${Untrusted}`;
  dataFolder: "absent" | "valid" | "invalid" | "kept-after-deletion";
  /** The install's conversations setting, only while one is set: its value, or "invalid" (then local-only). */
  conversationsSetting?: Allowance | "invalid";
}

/**
 * policyReader's options from the server's environment: the administrator file's other path (OMB_DATA_PROTECTION_POLICY)
 * and the install's conversations setting (OMB_DATA_PROTECTION_CONVERSATIONS), each only while it is set and not empty.
 */
export function policyEnvironment(env: Record<string, string | undefined>): { administratorOverride?: string; conversationsSetting?: string } {
  return {
    ...(env.OMB_DATA_PROTECTION_POLICY ? { administratorOverride: env.OMB_DATA_PROTECTION_POLICY } : {}),
    ...(env.OMB_DATA_PROTECTION_CONVERSATIONS ? { conversationsSetting: env.OMB_DATA_PROTECTION_CONVERSATIONS } : {}),
  };
}

/** The line a policy change is logged with, in the server's log and the operating system's. */
export function policyChangeLine(change: PolicyChange): string {
  const setting = change.conversationsSetting === undefined ? "" : `, conversations setting ${change.conversationsSetting}`;
  return `policy ${change.fingerprint}: administrator ${change.administrator}, enforcing code ${change.code}, data folder ${change.dataFolder}${setting}`;
}

/** What the install's conversations setting (`OMB_DATA_PROTECTION_CONVERSATIONS`) reads as: an allowance, or "invalid". */
export function conversationsSettingOf(value: string): Allowance | "invalid" {
  return value === "any" || value === "approved" || value === "local-only" ? value : "invalid";
}

/**
 * The install's default policy: DEFAULT_POLICY, its conversations lowered to the install's setting (local-only for a
 * value that is not an allowance; an empty one is no setting, as with OMB_DATA_PROTECTION_POLICY). It never raises
 * anything. It stands in for DEFAULT_POLICY wherever that applies, so only a trusted administrator file, with the
 * enforcing code out of the server user's reach, can open it.
 */
export function installDefaults(setting: string | undefined): DataProtectionPolicy {
  if (!setting) return DEFAULT_POLICY;
  const allowance = conversationsSettingOf(setting);
  return { ...DEFAULT_POLICY, conversations: lower(DEFAULT_POLICY.conversations, allowance === "invalid" ? "local-only" : allowance) };
}

function restrictionOnly(administrator: DataProtectionPolicy, defaults: DataProtectionPolicy): DataProtectionPolicy {
  return {
    knowledgeBase: lower(defaults.knowledgeBase, administrator.knowledgeBase),
    conversations: lower(defaults.conversations, administrator.conversations),
    speech: lower(defaults.speech, administrator.speech),
    approvedInstances: [],
    ...(administrator.pinned ? { pinned: administrator.pinned } : {}),
    ...(administrator.documents ? { documents: administrator.documents } : {}),
  };
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function policyReader(options: {
  dataDir: string;
  administratorFile?: string;
  /** Another administrator path, used only while the built-in one does not exist; once configured, it must be there. */
  administratorOverride?: string;
  identity?: TrustEnvironment;
  codeProtection?: () => CodeProtection;
  /** The install's conversations setting (`OMB_DATA_PROTECTION_CONVERSATIONS`), read once when the server starts; empty is unset. */
  conversationsSetting?: string;
  onChange?(change: PolicyChange): void;
}): () => DataProtectionPolicy {
  const own = join(options.dataDir, POLICY_FILE);
  const setting = options.conversationsSetting || undefined;
  const defaults = installDefaults(setting);
  const reported = setting === undefined ? {} : { conversationsSetting: conversationsSettingOf(setting) };
  const adminPath = options.administratorFile ?? ADMINISTRATOR_POLICY_FILE;
  let lastRestriction: { restriction: Restriction; sha: string } | null = null;
  let lastFingerprint = "";
  return () => {
    const kept: KeptRestriction | null = lastRestriction;
    const identity = options.identity ?? serverIdentity();
    const builtIn = readAdministratorFile(adminPath, identity);
    const overridden = !builtIn.trusted && builtIn.reason === "missing" && options.administratorOverride !== undefined;
    const admin = overridden ? readAdministratorFile(options.administratorOverride!, identity) : builtIn;
    const protection = options.codeProtection?.() ?? enforcingCodeProtected(identity);
    const code: PolicyChange["code"] = protection.protected ? "protected" : `unprotected:${protection.reason}`;
    let base: DataProtectionPolicy;
    let administrator: PolicyChange["administrator"];
    let adminSha = "";
    if (admin.trusted) {
      adminSha = digest(admin.content);
      const parsed = parseAdministratorPolicy(admin.content, defaults);
      administrator = parsed.unreadable ? "invalid" : "trusted";
      base = parsed.unreadable ? parsed : protection.protected ? { ...parsed, enforced: true } : restrictionOnly(parsed, defaults);
    } else if (admin.reason === "missing" && !overridden) {
      base = defaults;
      administrator = "absent";
    } else {
      base = UNTRUSTED_POLICY;
      administrator = `untrusted:${admin.reason}`;
    }
    const file = readOwnFile(own);
    let dataFolder: PolicyChange["dataFolder"];
    if (file.state === "read") {
      lastRestriction = { restriction: parseRestriction(file.content), sha: digest(file.content) };
      dataFolder = lastRestriction.restriction === "invalid" ? "invalid" : "valid";
    } else if (file.state === "unusable") {
      lastRestriction = { restriction: "invalid", sha: "unusable" };
      dataFolder = "invalid";
    } else {
      dataFolder = lastRestriction ? "kept-after-deletion" : "absent";
    }
    const policy = tighten(base, lastRestriction?.restriction ?? null);
    // The setting joins the fingerprint only while it is set, so a policy without it keeps the fingerprint it had.
    const settingPart = reported.conversationsSetting === undefined ? "" : `:conversations=${reported.conversationsSetting}`;
    const fingerprint = digest(`${administrator}:${adminSha}:${code}:${dataFolder}:${lastRestriction?.sha ?? ""}${settingPart}`).slice(0, 16);
    const change = { fingerprint, administrator, code, dataFolder, ...reported };
    if (fingerprint !== lastFingerprint) {
      lastFingerprint = fingerprint;
      options.onChange?.(change);
    }
    const read = { ...policy, fingerprint };
    showRead(() => ({ administrator: admin, overridden, code: protection, file, kept, ...(setting === undefined ? {} : { conversationsSetting: setting }), policy: read, change, keptAfter: lastRestriction }));
    return read;
  };
}

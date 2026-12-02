// The agent platform's writer RPC: while the Python app writes agent-platform.db, the writes this server still makes
// outside the platform's routes go to it, so the store keeps one writer: a deleted bot's publication and drafts, the
// SQL Agent draft a new bot starts with, a person who left the team, the audit rows of a delegation refused or a
// `sqlserver://` load, and a connection moved from the old connections file.
//
// Security invariants:
// - On the app's own socket, under this server's own principal (`s1.`), bound to the method and the
//   `/internal/platform-write/<op>` path. A forwarded request's principal never opens `/internal`.
// - No request is held in flight: everything a write needs is in its body, so the app may ask the host socket nothing
//   about it.
// - No secret is ever in a body: a connection's password is kept in this server's Vault first, and only its reference
//   is sent.
// - A body is built here from typed values and capped at PLATFORM_WRITE_BODY_MAX before it is sent; the reply is read up
//   to PLATFORM_WRITE_REPLY_MAX, and anything but a 200 `{ok: true}` (or a save's refusal) is a failure.
// - The app refuses every write unless it was launched as the platform's writer.
import type { BotCapabilityConfig } from "../../shared/agent-platform.ts";
import type { AuditRowWrite } from "../agent-platform/audit.ts";
import type { Principal } from "../agent-platform/principal.ts";
import { PYTHON_APP_BAD_REPLY } from "./forward.ts";
import { callApp, type InternalCallFailure } from "./internal-call.ts";
import type { PythonSidecar } from "./sidecar.ts";

export const PLATFORM_WRITE_PATH = "/internal/platform-write";
export const PLATFORM_WRITE_OPS = ["forget-bot", "sql-agent-draft", "person-left", "audit", "save-connector"] as const;
export type PlatformWriteOp = (typeof PLATFORM_WRITE_OPS)[number];
/** The longest body sent (be/app platform/write_routes.py BODY_MAX): a SQL Agent draft's configuration is the largest,
 * a few kilobytes. */
export const PLATFORM_WRITE_BODY_MAX = 64 * 1024;
/** The longest reply read: the app's answers are a few hundred bytes. */
export const PLATFORM_WRITE_REPLY_MAX = 64 * 1024;
export const PLATFORM_WRITE_TIMEOUT_MS = 15_000;
/** How long a write made at start waits for the app's first launch. */
export const PLATFORM_WRITE_READY_MS = 60_000;

/** The app did not take a write (gone, too slow, a reply that cannot be read, or a body too large to send): it may or
 * may not have landed, except a body never sent. */
export class PlatformWriterUnreachable extends Error {
  readonly failure: InternalCallFailure | { failed: "too-large"; error: string };
  constructor(failure: InternalCallFailure | { failed: "too-large"; error: string }) {
    super(`the Python app did not take the agent platform write: ${failure.error}`);
    this.failure = failure;
  }
}

/** A connection the app would not save, as the registry refuses one (its status, words and issues). */
export interface PlatformSaveRefusal { status: number; error: string; issues?: Array<{ path: string; message: string }> }

export interface PlatformConnectorSave {
  /** The id the connection is saved under: this server's, so the Vault entry is bound to it before the app has it. */
  connector: string;
  /** The connector's input as `saveConnector` takes it, without a password. */
  input: Record<string, unknown>;
  /** The Vault reference of the password this server kept for it. */
  credentialRef: string | null;
  actor: Principal;
}

export interface PlatformWriterClient {
  forgetBot(bot: string): Promise<void>;
  sqlAgentDraft(draft: { bot: string; config: BotCapabilityConfig; actor: Principal; note: string }): Promise<void>;
  personLeft(email: string, actor: Principal): Promise<void>;
  audit(row: AuditRowWrite): Promise<void>;
  /** Null once saved; the refusal when the app would not save it. */
  saveConnector(save: PlatformConnectorSave): Promise<PlatformSaveRefusal | null>;
  /** Resolves true once an app is ready to take writes, false after PLATFORM_WRITE_READY_MS. */
  whenReady(): Promise<boolean>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A write's body: the JSON of its typed values, or null when it is longer than the app reads. */
export function platformWriteBody(fields: Record<string, unknown>): Buffer | null {
  const body = Buffer.from(JSON.stringify(fields), "utf8");
  return body.length > PLATFORM_WRITE_BODY_MAX ? null : body;
}

export function createPlatformWriterClient(options: {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal" | "whenReady">;
  timeoutMs?: number;
  now?: () => number;
}): PlatformWriterClient {
  const timeoutMs = options.timeoutMs ?? PLATFORM_WRITE_TIMEOUT_MS;
  const write = async (op: PlatformWriteOp, fields: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const body = platformWriteBody(fields);
    if (!body) throw new PlatformWriterUnreachable({ failed: "too-large", error: `the ${op} write is longer than the app reads` });
    const reply = await callApp(options.sidecar, null, { path: `${PLATFORM_WRITE_PATH}/${op}`, body, timeoutMs, replyMax: PLATFORM_WRITE_REPLY_MAX }, options.now);
    if ("failed" in reply) throw new PlatformWriterUnreachable(reply);
    if (reply.status !== 200 || !isObject(reply.json)) throw new PlatformWriterUnreachable({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    return reply.json;
  };
  const done = async (op: PlatformWriteOp, fields: Record<string, unknown>) => {
    const answer = await write(op, fields);
    if (answer.ok !== true || Object.keys(answer).length !== 1) throw new PlatformWriterUnreachable({ failed: 502, error: PYTHON_APP_BAD_REPLY });
  };
  return {
    whenReady: () => options.sidecar.whenReady(PLATFORM_WRITE_READY_MS),
    forgetBot: (bot) => done("forget-bot", { bot }),
    sqlAgentDraft: ({ bot, config, actor, note }) => done("sql-agent-draft", { bot, config, actor, note }),
    personLeft: (email, actor) => done("person-left", { email, actor }),
    audit: (row) => done("audit", { row }),
    async saveConnector({ connector, input, credentialRef, actor }) {
      if (Object.hasOwn(input, "password")) throw new Error("a connection's password is never sent to the Python app");
      const answer = await write("save-connector", { connector, input, credentialRef, actor });
      if (answer.ok === true && Object.keys(answer).length === 1) return null;
      const refused = answer.refused;
      if (isObject(refused) && Number.isInteger(refused.status) && typeof refused.error === "string") {
        const issues = Array.isArray(refused.issues) ? refused.issues.filter((issue): issue is { path: string; message: string } =>
          isObject(issue) && typeof issue.path === "string" && typeof issue.message === "string") : undefined;
        return { status: refused.status as number, error: refused.error, ...(issues ? { issues } : {}) };
      }
      throw new PlatformWriterUnreachable({ failed: 502, error: PYTHON_APP_BAD_REPLY });
    },
  };
}

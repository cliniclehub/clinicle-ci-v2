// The seeded clinic the sign-in characterization suite runs against (auth-matrix.e2e.test.ts), and the client it sends
// with. The data folder is the contract: people.db, sessions.json (written by hand here, so its on-disk shape and token
// digests are pinned too), team-roles.json and the environment id. To check another server, seed a folder, start that
// server on it, then run the suite with OMB_AUTH_MATRIX_BASE_URL set:
//   node be/ai/server/testing/auth-matrix.ts <empty data folder>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createPeopleStore, PEOPLE_FILE, PERSON_SESSION_PREFIX } from "../people-store.ts";
import { sectionsFileFor } from "../section-context.ts";
import { createTeamRoles } from "../team-roles.ts";

const DAY = 24 * 3_600_000;
export const ENVIRONMENT_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const VECTORS = JSON.parse(readFileSync(new URL("./fixtures/password-hash-vectors.json", import.meta.url), "utf8")) as Array<{ password: string; hash: string }>;
/** What this install's proxy sends in Proxy-Authorization, so that the address it names is believed (proxy-secret.ts). */
export const PROXY_SECRET = "auth-matrix-proxy-secret-0123456789abcdefgh";
/** Every account's password but `accents`'s. Its hash is a stored vector: an existing hash must keep verifying. */
export const PASSWORD = VECTORS[0]!.password;
/** Hashed from the composed (NFC) form. */
export const ACCENTED_PASSWORD = VECTORS[4]!.password;

export const PEOPLE = {
  owner: { email: "owner@clinic.example", role: "owner" },
  admin: { email: "admin@clinic.example", role: "admin" },
  /** Manages Ops. */
  head: { email: "head@clinic.example", role: "staff" },
  /** In Ops. */
  nurse: { email: "nurse@clinic.example", role: "staff" },
  /** In Billing. */
  clerk: { email: "clerk@clinic.example", role: "staff" },
  /** In no department, at another domain. */
  floater: { email: "floater@partner.example", role: "staff" },
  support: { email: "support@clinicle.example", role: "platform" },
  /** Loses the admin role during the run. */
  mover: { email: "mover@clinic.example", role: "admin" },
  /** Changes their password during the run. */
  changer: { email: "changer@clinic.example", role: "staff" },
  accents: { email: "accents@clinic.example", role: "staff" },
  leaver: { email: "leaver@clinic.example", role: "staff" },
} as const;
export type Who = keyof typeof PEOPLE;

/** A fixed bearer for each seeded session: `omb_sess_` and 43 base64url characters. */
export const seededToken = (name: string): string => `omb_sess_${name}${"0".repeat(43 - name.length)}`;

interface Seeded {
  scopes: Array<"admin" | "client">;
  /** Days since it was opened, and days of life left (negative: over). */
  age: number;
  left: number;
  person?: Who;
  email?: string;
  cookieOnly?: true;
  token?: true;
}
export const SESSIONS = {
  deviceAdmin: { scopes: ["admin", "client"], age: 0, left: 30 },
  deviceClient: { scopes: ["client"], age: 0, left: 30 },
  browserOnly: { scopes: ["client"], age: 0, left: 30, cookieOnly: true },
  expired: { scopes: ["admin", "client"], age: 31, left: -0.01 },
  halfLeft: { scopes: ["client"], age: 20, left: 10 },
  cookieHalfLeft: { scopes: ["client"], age: 20, left: 10 },
  refusedHalfLeft: { scopes: ["client"], age: 20, left: 10 },
  moreThanHalf: { scopes: ["client"], age: 1, left: 20 },
  nearCap: { scopes: ["client"], age: 175, left: 2 },
  script: { scopes: ["client"], age: 20, left: 2, token: true },
  leaverEmail: { scopes: ["client"], age: 0, left: 30, person: "leaver" },
  overScoped: { scopes: ["admin", "client"], age: 0, left: 30, person: "nurse" },
  stranger: { scopes: ["client"], age: 0, left: 30, email: "stranger@elsewhere.example" },
  matched: { scopes: ["client"], age: 0, left: 30, person: "nurse" },
} as const satisfies Record<string, Seeded>;
export type SeededName = keyof typeof SESSIONS;

/** Writes the clinic into an empty data folder, before the server that reads it starts. */
export function seedAuthClinic(dataDir: string, now = Date.now()): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, "proxy"), { mode: 0o700 });
  writeFileSync(join(dataDir, "proxy", "secret"), PROXY_SECRET, { mode: 0o600 });
  writeFileSync(join(dataDir, "environment-id"), `${ENVIRONMENT_ID}\n`, { mode: 0o600 });
  writeFileSync(join(dataDir, "section-contexts.json"), JSON.stringify(sectionsFileFor(["Ops", "Billing"])));
  const roles = createTeamRoles(dataDir);
  roles.set("Ops", { members: [PEOPLE.head.email, PEOPLE.nurse.email], managers: [PEOPLE.head.email], access: "chat" });
  roles.set("Billing", { members: [PEOPLE.clerk.email], managers: [], access: "chat" });
  const people = createPeopleStore(join(dataDir, PEOPLE_FILE));
  const ids = new Map<Who, string>();
  for (const [who, { email, role }] of Object.entries(PEOPLE) as Array<[Who, (typeof PEOPLE)[Who]]>) {
    ids.set(who, people.create({ email, role, passwordHash: who === "accents" ? VECTORS[4]!.hash : VECTORS[0]!.hash }).id);
  }
  people.update(ids.get("leaver")!, { status: "disabled" });
  people.close();
  const sessions = (Object.entries(SESSIONS) as Array<[SeededName, Seeded]>).map(([name, one]) => ({
    id: `seed-${name}`,
    tokenHash: createHash("sha256").update(seededToken(name)).digest("hex"),
    label: name,
    scopes: one.scopes,
    createdAt: now - one.age * DAY,
    lastSeenAt: now - one.age * DAY,
    expiresAt: Math.round(now + one.left * DAY),
    ...(one.person ? { userId: `${PERSON_SESSION_PREFIX}${ids.get(one.person)}`, email: PEOPLE[one.person].email } : {}),
    ...(one.email ? { email: one.email } : {}),
    ...(one.cookieOnly ? { cookieOnly: true } : {}),
    ...(one.token ? { token: true } : {}),
  }));
  writeFileSync(join(dataDir, "sessions.json"), JSON.stringify({ version: 1, sessions }), { mode: 0o600 });
}

export interface Reply {
  status: number;
  /** Every Set-Cookie line. */
  cookies: string[];
  headers: Record<string, string | string[] | undefined>;
  text: string;
  /** The parsed JSON body, or {}. */
  body: any;
}

/** One request with exactly these headers: Host, Origin and Sec-Fetch-* are the caller's to forge, which fetch forbids.
 * An event stream answers as soon as its headers do. */
export function send(base: string, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, base), {
      method, agent: false,
      headers: { ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }), ...headers },
    }, (res) => {
      const done = (text: string) => {
        let parsed: unknown = {};
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode!, cookies: res.headers["set-cookie"] ?? [], headers: res.headers, text, body: parsed });
      };
      if (String(res.headers["content-type"]).startsWith("text/event-stream")) {
        done("");
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    });
    req.setTimeout(30_000, () => req.destroy(new Error(`no answer: ${method} ${path}`)));
    req.on("error", reject);
    req.end(payload);
  });
}

/** The refusal sentences a replacement must tell apart; an answer with a `code` is named by it instead. */
const REFUSALS: ReadonlyArray<[RegExp, string]> = [
  [/^unauthorized: this session has expired or was revoked/, "dead-session"],
  [/^unauthorized: this browser is not signed in/, "browser"],
  [/^unauthorized: this session belongs to a browser/, "cookie-only"],
  [/^forbidden: this request came through a proxy/, "proxied"],
  [/^forbidden: loopback host required/, "host"],
  [/^forbidden: cross-origin request/, "origin"],
  [/^forbidden: this browser's session makes changes only from its own page/, "own-page"],
  [/^forbidden: on this shared server a local request/, "service"],
  [/^forbidden: this session lacks the admin scope/, "scope"],
  [/^forbidden: this change must come from the desktop app/, "desktop-only"],
  [/^forbidden: invalid companion request/, "companion"],
  [/never its conversations/, "platform"],
];

/** "200", "403 scope", "401 dead-session": a status, and for a refusal which one. */
export function outcome(reply: Reply): string {
  if (reply.status < 400) return String(reply.status);
  const { code, error } = reply.body as { code?: string; error?: string };
  const named = code ?? REFUSALS.find(([pattern]) => pattern.test(error ?? ""))?.[1] ?? error ?? reply.text.slice(0, 80);
  return `${reply.status} ${named}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dataDir = process.argv[2];
  if (!dataDir) throw new Error("usage: node auth-matrix.ts <empty data folder>");
  seedAuthClinic(dataDir);
  console.log(`seeded ${dataDir}`);
}

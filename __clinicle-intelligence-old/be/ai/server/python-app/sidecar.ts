// Runs the Python app (be/app, `python -m clinicle_app`) as this server's child, over a Unix socket only.
// Protocol: be/app/src/clinicle_app/sidecar.py. The signing key is new for every launch and crosses only on the child's
// stdin, never in its environment; the child exits when that stdin closes, so it cannot outlive this process.
// Off unless OMB_PYTHON_APP=1: with it unset nothing here runs and no route is forwarded (python-app/index.ts).
//
// While it runs: a ping every LIVENESS_INTERVAL_MS checks the app still answers, and LIVENESS_MISSES missed in a row
// restart it (until then forwarded groups fall back and shadows drop, as for an app that is down). Each launch serves a
// socket of its own name, and the child's pid and identity are recorded in the data folder (child.json) while it runs:
// a server started after this one was killed outright waits for that child to end before it launches its own
// (waitForEarlierPythonApp), and refuses to start if it does not.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, renameSync, rmSync, statSync, writeSync, type Stats,
} from "node:fs";
import { Agent, request as httpRequest } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { startedProcessIsAlive, startedProcessRecord } from "../data-dir-lease.ts";
import { PRINCIPAL_HEADER, signInternalPrincipal, signPrincipal, type PrincipalClaims } from "./principal.ts";

/** The Python app beside this file in the repository. A packaged server's bundle is elsewhere (dist-server), where this
 * names a folder outside the package: there OMB_PYTHON_APP_DIR must name it. */
const DEFAULT_APP_DIR = fileURLToPath(new URL("../../../app/", import.meta.url));
/** Run from the TypeScript sources (a checkout), not from the esbuild bundle a package ships (index.ts's `fromSource`). */
const FROM_SOURCE = import.meta.url.endsWith(".ts");
/** What the app's folder must say it is (be/app/pyproject.toml). */
const APP_PROJECT = "clinicle-app";
/** The liveness ping: its path (answered by the app's event loop), how often, and how many missed in a row restart the
 * app. A request this server stopped waiting for (504) runs on in the app, so no group's timeout bounds how much work
 * the app holds at once: what bounds the ping's wait is that the app never builds a report on its event loop (worker
 * threads, a few at a time; more wait, or are refused 503 busy). Only a loop held for LIVENESS_MISSES whole intervals
 * is taken for a hung app. */
const LIVE_PATH = "/internal/live";
export const LIVENESS_INTERVAL_MS = 10_000;
export const LIVENESS_MISSES = 4;
/** How long a server starting up waits for an earlier server's child to end by itself (it does, PARENT_GONE_GRACE_S of
 * sidecar.py after its parent is gone), before it refuses to start. */
export const EARLIER_APP_WAIT_MS = 6_000;
const CHILD_RECORD = "child.json";
/** Far past any record this server writes: a larger file is not one. */
const CHILD_RECORD_MAX = 64 * 1024;
/** How long a connection to the app may sit idle before this server closes it: well under the app's own keep-alive
 * (uvicorn's timeout_keep_alive, sidecar.py KEEP_ALIVE_S), so this server never writes a request on a connection the app
 * is closing that moment. Node's global agent keeps an idle socket 5 s, and uvicorn's default closes one at 5 s: a
 * request sent about then was reset, and answered 502 (the cross-slice soak run). */
export const APP_SOCKET_IDLE_MS = 4_000;
/** The agent every request to the app's socket goes through: forward.ts, shadow.ts and the liveness ping. */
export const appAgent = new Agent({ keepAlive: true, timeout: APP_SOCKET_IDLE_MS });
/** The errors of a request written on a kept-alive connection the app had just closed, before any of it was read. */
const RESET_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "EPIPE"]);

/** Whether a request that failed with `error` may be sent once more on a new connection: it was written on a reused
 * connection (`reusedSocket`) the app reset before any byte of a reply, so it was never read. The caller decides it
 * changes nothing (a GET, a shadow comparison) and was not stopped on purpose. */
export function resetOnReuse(request: { reusedSocket?: boolean }, error: NodeJS.ErrnoException): boolean {
  return request.reusedSocket === true && RESET_CODES.has(error.code ?? "");
}
/** Each launch's socket: a name of its own, so no launch answers on a path an earlier launch's child could still hold. */
const APP_SOCKET = /^app(?:-[0-9a-f]{8})?\.sock$/;
/** sun_path is 104 bytes on macOS and 108 on Linux, counting the terminator. */
const SOCKET_PATH_MAX = 100;
const READY_TIMEOUT_MS = 20_000;
// Together under graceful-shutdown.ts's 6 s deadline. Past it the server exits anyway, and the child still stops:
// its stdin closes with this process.
const STOP_GRACE_MS = 2_000;
const KILL_GRACE_MS = 1_500;
/** A launch that stayed up this long resets the backoff. */
const HEALTHY_UPTIME_MS = 60_000;
export const RESTART_BACKOFF_MS: readonly number[] = [1_000, 3_000, 8_000, 15_000, 30_000];
const LOG_LINE_MAX = 2_000;
const CHILD_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "DOCLING_ARTIFACTS_PATH"] as const;
/** Switches a ported route reads, as its TypeScript twin reads them from this process's environment. */
const CHILD_SWITCH_KEYS = ["OMB_ENABLE_ANNOUNCEMENTS_FETCH", "OMB_DISABLE_ANNOUNCEMENTS"] as const;
/** The proxy settings this process's own fetch uses, handed on only while it uses them (NODE_USE_ENV_PROXY): the app's
 * outbound requests then take the same route as this server's (be/app/src/clinicle_app/core/outbound.py). */
const PROXY_ENV_KEYS = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "no_proxy", "NO_PROXY"] as const;

export interface PythonAppSettings {
  enabled: boolean;
  python: string;
  appDir: string;
  routes: readonly string[];
  /** Libraries whose answers the Python app's ports check in shadow (OMB_PYTHON_SHADOW; shadow.ts). */
  shadow: readonly string[];
  /** Why OMB_PYTHON_APP=1 was not honoured, said once at start. */
  refusal?: string;
}

/** Where this server runs, as far as the app cares: a package's bundle, a Team Cloud, a hosted workspace. */
export interface PythonAppWorkspace {
  /** Run from the esbuild bundle (a package), not from a checkout's TypeScript. */
  bundled?: boolean;
  /** A Team Cloud (index.ts CLOUD_TEAM). */
  teamCloud?: boolean;
  /** A hosted workspace (index.ts HOSTED_WORKSPACE). */
  hosted?: boolean;
}

/** Whether `appDir`'s pyproject.toml says it is the Python app ([project] name = "clinicle-app"). */
export function namesThePythonApp(appDir: string): boolean {
  let text: string;
  try { text = readFileSync(join(appDir, "pyproject.toml"), "utf8"); } catch { return false; }
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (header) { section = header[1]!.trim(); continue; }
    const name = /^\s*name\s*=\s*(["'])([^"']*)\1\s*(?:#.*)?$/.exec(line);
    if (section === "project" && name) return name[2] === APP_PROJECT;
  }
  return false;
}

export function pythonAppSettings(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, workspace: PythonAppWorkspace = {}): PythonAppSettings {
  const appDir = env.OMB_PYTHON_APP_DIR?.trim() || DEFAULT_APP_DIR;
  const venvPython = join(appDir, ".venv", "bin", "python");
  const python = env.OMB_PYTHON_BIN?.trim() || (existsSync(venvPython) ? venvPython : "python3");
  const routes = (env.OMB_PYTHON_ROUTES ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const shadow = (env.OMB_PYTHON_SHADOW ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const wanted = env.OMB_PYTHON_APP?.trim() === "1";
  const refused = (refusal: string): PythonAppSettings => ({ enabled: false, python, appDir, routes, shadow, refusal });
  if (!wanted) return { enabled: false, python, appDir, routes, shadow };
  if (platform === "win32") return refused("the Python app serves a Unix socket, so it runs on macOS and Linux only");
  // A Team Cloud's and a hosted workspace's members see each other's agents through narrowing the app's routes have not
  // been checked against yet (the member matrix); only a sealed test run, which runs that matrix, starts it there.
  if ((workspace.teamCloud || workspace.hosted) && env.OMB_TEST_SEALED_PATH !== "1") {
    return refused(`the Python app is not yet checked for a ${workspace.teamCloud ? "Team Cloud's" : "hosted workspace's"} members, so it stays off here`);
  }
  // A package's bundle has no Python app beside it: the default folder would be outside the package, where any folder
  // and `python3` from PATH would be run.
  if ((workspace.bundled ?? !FROM_SOURCE) && !env.OMB_PYTHON_APP_DIR?.trim()) {
    return refused("a packaged server runs the Python app only from the folder OMB_PYTHON_APP_DIR names");
  }
  if (!namesThePythonApp(appDir)) return refused(`${appDir} is not the Python app's folder (its pyproject.toml does not name ${APP_PROJECT})`);
  return { enabled: true, python, appDir, routes, shadow };
}

export type PythonAppStatus = "starting" | "ready" | "restarting" | "stopped";

export interface PythonSidecar {
  readonly enabled: true;
  status(): PythonAppStatus;
  socketPath(): string;
  /** Where the Python app asks this server its questions (host.ts), beside the app's own socket. */
  hostSocketPath(): string;
  /** The running child's launch key, which host.ts checks the app's questions against; null while none is ready. */
  hostKey(): Buffer | null;
  /** The running child's pid, or null between launches. */
  pid(): number | null;
  /** The principal of a request forward.ts forwards. Throws while no child is ready: only a ready child holds the key
   * that verifies this. */
  sign(claims: PrincipalClaims): string;
  /** The principal of this server's own call (a shadow comparison; principal.ts signInternalPrincipal), which only the
   * app's `/internal/*` paths take. Throws while no child is ready. */
  signInternal(claims: PrincipalClaims): string;
  /** `listener` is called each time a child becomes ready, a restarted one included. */
  onReady(listener: () => void): void;
  /** Resolves true once a child is ready, false after timeoutMs or once stopped. */
  whenReady(timeoutMs: number): Promise<boolean>;
  close(): Promise<void>;
}

export interface SidecarOptions {
  settings: Pick<PythonAppSettings, "python" | "appDir">;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Tests only: run this instead of `<python> -m clinicle_app`. */
  command?: { file: string; args: readonly string[] };
  readyTimeoutMs?: number;
  backoffMs?: readonly number[];
  /** Tests only: the liveness ping's interval, and how many missed in a row restart the app. */
  livenessMs?: number;
  livenessMisses?: number;
  /** The route groups this server forwards (groups.ts activeGroups), told to the child on its launch line (it sees no
   * OMB_PYTHON_ROUTES), which logs them at start. */
  groups?: readonly string[];
  /** Who writes the Knowledge Base (index.ts knowledgeWriterFor), told to the child on its launch line: the app takes
   * this value, and never works it out from the groups itself. */
  knowledgeWriter?: "here" | "app";
  /** Who writes the agent platform's store (index.ts platformWriterFor), told to the child on its launch line as the
   * Knowledge Base's writer is. */
  platformWriter?: "here" | "app";
  /** Whether the launch line carries this process's collation (collationHandshake): set while `grants` is shadowed or a
   * platform read group is on. */
  collation?: boolean;
  /** Who owns waits.json (groups.ts waitsOwnerOf), told to the child on its launch line as the writer is. */
  waitsOwner?: "here" | "app";
  /** Who owns webhooks.json (groups.ts webhooksOwnerOf), likewise. */
  webhooksOwner?: "here" | "app";
  /** Who owns app-triggers.json (groups.ts appEventsOwnerOf), likewise. */
  appEventsOwner?: "here" | "app";
  /** Slice 4d2: the vector database the app reaches itself (vectors.ts), by its address only, on the launch line. */
  vectors?: { milvus: string };
  /** Tests only: the Node the child is told it runs beside (its tables and zone rules). */
  versions?: NodeJS.ProcessVersions;
}

/** The folder the app's sockets go in: the data folder's python-app (0700), or for a data folder too long to hold a
 * socket path (a macOS temp home), a fresh owner-only folder under /tmp. The longest name is a launch's own socket. */
function socketLocation(dataDir: string): { dir: string; host: string; temporaryDir: string | null } {
  const dir = join(dataDir, "python-app");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (Buffer.byteLength(join(dir, "app-00000000.sock")) <= SOCKET_PATH_MAX) return { dir, host: join(dir, "host.sock"), temporaryDir: null };
  const temporaryDir = mkdtempSync("/tmp/omb-py-");
  return { dir: temporaryDir, host: join(temporaryDir, "host.sock"), temporaryDir };
}

/** A launch's own socket, named afresh each time (APP_SOCKET). */
const launchSocket = (dir: string) => join(dir, `app-${randomBytes(4).toString("hex")}.sock`);

/** What the data folder records of the running child, so a later server can tell whether it still runs. */
export interface ChildRecord extends ReturnType<typeof startedProcessRecord> {
  /** Its arguments, as its command line shows them (`-m clinicle_app`). */
  args: string;
}

const childRecordPath = (dataDir: string) => join(dataDir, "python-app", CHILD_RECORD);

/** The argument every launch adds to the app's command line, naming its data folder by a digest (`ps` shows every
 * user's arguments): a later server tells this folder's app from a process that took its pid since, another folder's
 * app included. The folder is named by its device and inode, not its path, which a case variant (macOS volumes are
 * case-insensitive, and realpath keeps the case it is given), a link or a rename changes. The app ignores it. */
export function dataDirArgument(dataDir: string): string {
  const folder = statSync(dataDir, { bigint: true });
  return `--omb-data-dir=${createHash("sha256").update(`${folder.dev}:${folder.ino}`).digest("hex").slice(0, 16)}`;
}

function writeChildRecord(dataDir: string, pid: number, args: readonly string[]): void {
  const path = childRecordPath(dataDir);
  const record: ChildRecord = { ...startedProcessRecord(pid), args: args.join(" ") };
  const temporary = `${path}.${process.pid}.tmp`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
    // On disk before the rename, so a power loss never leaves the name on an empty file.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

const refusingRecord = (path: string, why: string, cause?: unknown) =>
  new Error(`python-app: ${path} ${why}; if no Clinicle Intelligence is running, delete it and start again`, { cause });

/** The record's text, or null without one. Only a regular file this user owns is opened, and never waited on: anything
 * else (a FIFO, a link, a folder, another user's file) is refused unopened. An empty one is none: a record cut short by
 * a power loss before its data reached the disk. */
function readChildRecord(path: string): string | null {
  let seen: Stats;
  try {
    seen = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`python-app: cannot read ${path}; refusing to start beside a Python app that may still run`, { cause: error });
  }
  if (!seen.isFile()) throw refusingRecord(path, "is not a file");
  const uid = process.getuid?.();
  if (uid !== undefined && seen.uid !== uid) throw refusingRecord(path, "is not this user's");
  if (seen.size === 0) return null;
  if (seen.size > CHILD_RECORD_MAX) throw refusingRecord(path, "is unreadable");
  return openedChildRecord(path, seen);
}

/** The text of the file `seen` (its lstat) describes, opened without following a link or waiting on a FIFO, and read
 * only if the name still holds that same regular file: what took its place since is refused. */
export function openedChildRecord(path: string, seen: Stats): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(`python-app: cannot read ${path}; refusing to start beside a Python app that may still run`, { cause: error });
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== seen.ino || opened.dev !== seen.dev) throw refusingRecord(path, "changed while it was read");
    const buffer = Buffer.alloc(Math.min(opened.size, CHILD_RECORD_MAX));
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function forgetChildRecord(dataDir: string, pid: number): void {
  try {
    const record = JSON.parse(readFileSync(childRecordPath(dataDir), "utf8")) as { pid?: unknown };
    if (record.pid === pid) rmSync(childRecordPath(dataDir), { force: true });
  } catch { /* none, or another launch's */ }
}

/** A running process's process group and arguments, or null once it is gone or has exited unreaped (a zombie answers no
 * socket and does no work). */
export type ShownProcess = { group: number; args: readonly string[] } | null;

/** What /proc (Linux) or `ps` (elsewhere) shows of `pid`; throws when it cannot be read. */
function shownProcess(pid: number): ShownProcess {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") return null;
      return { group: Number(fields[2]), args: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  const shown = execFileSync("/bin/ps", ["-o", "pgid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  const [group, ...args] = shown.split(/\s+/);
  return { group: Number(group), args };
}

/** Whether the process `record` names is still this data folder's app: alive by the lease's rules (same machine and
 * boot, and on Linux the same start time), a group of its own, running the recorded arguments and this folder's
 * dataDirArgument, so neither a reused pid nor another folder's app is taken for it. One that cannot be read is taken
 * as alive. */
export function earlierAppAlive(record: ChildRecord, dataDir: string, show: (pid: number) => ShownProcess = shownProcess): boolean {
  if (!startedProcessIsAlive(record)) return false;
  let shown: ShownProcess;
  try {
    shown = show(record.pid);
  } catch {
    return true;
  }
  return shown !== null && shown.group === record.pid && shown.args.join(" ").includes(record.args) && shown.args.includes(dataDirArgument(dataDir));
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Before this server launches its own Python app (python-app/index.ts, only when it will): an earlier server's app that
 * still runs (that server was killed outright, so it never stopped its child) could answer on its socket or finish work
 * beside this one. Waits up to `waitMs` for it to end by itself, as it does once its parent is gone (sidecar.py
 * PARENT_GONE_GRACE_S), then clears its record and sockets; throws if it is still running. It never signals that
 * process: a pid read from a file may by now be another program's. Without a record (the app was never on here) it does
 * nothing.
 */
export function waitForEarlierPythonApp(dataDir: string, options: { waitMs?: number; alive?: (record: ChildRecord) => boolean } = {}): void {
  const path = childRecordPath(dataDir);
  const raw = readChildRecord(path);
  if (raw === null) return;
  let record: ChildRecord;
  try {
    record = JSON.parse(raw) as ChildRecord;
    // One this build cannot read (another version's) is not taken for a child that is gone.
    const valid = record && typeof record === "object" && record.version === 1 && Number.isSafeInteger(record.pid) && record.pid > 0 &&
      typeof record.host === "string" && typeof record.createdAt === "number" && typeof record.args === "string";
    if (!valid) throw new Error("not a record of the Python app");
  } catch (error) {
    throw refusingRecord(path, "is unreadable", error);
  }
  const alive = options.alive ?? ((earlier: ChildRecord) => earlierAppAlive(earlier, dataDir));
  const deadline = Date.now() + (options.waitMs ?? EARLIER_APP_WAIT_MS);
  while (alive(record)) {
    if (Date.now() >= deadline) {
      throw new Error(`python-app: the Python app of this data folder's previous server (process ${record.pid}) is still running; stop it (kill ${record.pid}) and start again`);
    }
    sleepSync(100);
  }
  rmSync(path, { force: true });
  const dir = join(dataDir, "python-app");
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { /* no folder */ }
  for (const name of names) if (APP_SOCKET.test(name)) rmSync(join(dir, name), { force: true });
}

/** Asks the app's event loop whether it still answers: true for a 200 within `timeoutMs`, false otherwise. */
function ping(socketPath: string, key: Buffer, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let answered = false;
    const finish = (live: boolean) => { if (!answered) { answered = true; clearTimeout(timer); resolve(live); } };
    let header: string;
    try {
      header = signInternalPrincipal(key, { rid: randomUUID(), iat: Date.now(), method: "GET", path: LIVE_PATH, auth: { kind: "loopback", scopes: ["admin"], trust: "service" } });
    } catch {
      return resolve(false);
    }
    const asked = httpRequest({ agent: appAgent, socketPath, path: LIVE_PATH, method: "GET", headers: { host: "python-app", [PRINCIPAL_HEADER]: header } });
    const timer = setTimeout(() => { asked.destroy(); finish(false); }, timeoutMs);
    timer.unref();
    asked.on("response", (reply) => {
      reply.on("error", () => finish(false));
      reply.on("end", () => finish(reply.statusCode === 200));
      reply.resume();
    });
    asked.on("error", () => finish(false));
    asked.end();
  });
}

/** Whether this process's fetch goes through the proxy its environment names (Node 24: NODE_USE_ENV_PROXY=1 or
 * --use-env-proxy). The flag counts however Node takes it: with any value, with _ for -, and quoted in NODE_OPTIONS. */
export function usesEnvProxy(env: NodeJS.ProcessEnv, execArgv: readonly string[] = process.execArgv): boolean {
  if (env.NODE_USE_ENV_PROXY === "1") return true;
  // NODE_OPTIONS' words as Node reads them: a double-quoted stretch keeps its spaces, and a backslash in it the next
  // character.
  const options = ((env.NODE_OPTIONS ?? "").match(/(?:[^\s"]|"(?:\\.|[^"\\])*"?)+/gu) ?? [])
    .map((word) => word.replace(/"((?:\\.|[^"\\])*)"?/gu, (_, quoted: string) => quoted.replace(/\\(.)/gu, "$1")));
  return [...execArgv, ...options].some((flag) => /^--use[-_]env[-_]proxy(?:=|$)/u.test(flag));
}

/** Inputs on which the ways a C compiler may build V8's Math.log round apart (fdlibm with or without fused multiply-adds):
 * the app picks the one that gives this process's values (be/app/src/clinicle_app/core/jsmath.py), since the router's
 * thresholds compare logarithms. */
export const MATH_LOG_PROBES: readonly number[] = [
  14, 1.2307692307692308, 1.2666666666666666, 1.2941176470588236, 3.2857142857142856, 1.4375, 5.142857142857143,
  1.1612903225806452, 1.3103448275862069, 2, 3, 10,
];

export function mathLogProbes(): [number, number][] {
  return MATH_LOG_PROBES.map((x) => [x, Math.log(x)]);
}

/** Pairs on which collations differ: by locale (å, ch, ä), by version (Han, Hangul, lone surrogates), by normalization
 * (a non-FCD mark order), by case and width, and on the ASCII that V8 compares on its own fast path. */
export const COLLATION_PROBES: readonly (readonly [string, string])[] = [
  ["a_x", "a-x"], ["a-x", "a0"], ["a0", "A1"], ["A1", "ab"], ["a", "A"], ["10", "2"], ["a", "a\u0000"], ["ab", "a b"],
  ["\u00e9", "e\u0301"], ["a\u0301\u0328", "a\u0328\u0301"], ["\u00c5\u0323", "A\u0323\u030a"], ["\u00e5", "z"], ["ch", "cz"],
  ["\u00e4", "ae"], ["\u00df", "ss"], ["\ufb01", "fi"], ["\uff21", "A"], ["i", "\u0131"], ["\uac00", "\u1100\u1161"],
  ["\u4e00", "\u4e8c"], ["\ud800", "\udc00"], ["\u{1F600}", "\u{1F601}"], ["\u0628", "\u0627"], ["\u0e40\u0e01", "\u0e01\u0e40"],
];

/** This process's default collation, as String.prototype.localeCompare uses it: its locale and the sign of each probe. */
export function collationHandshake(): { locale: string; probes: [string, string, number][] } {
  return { locale: new Intl.Collator().resolvedOptions().locale, probes: COLLATION_PROBES.map(([a, b]) => [a, b, Math.sign(a.localeCompare(b))]) };
}

/** The Unicode versions the Python app holds tables of, each with the ICU a Node of that version carries
 * (be/app/src/clinicle_app/core/nodetables.py SUPPORTED). */
export const NODE_TABLES: Readonly<Record<string, string>> = { "17.0": "78.3", "18.0": "79.1" };

/** Whether the Python app answers as this Node does: a Node 24 (another major reads lines, URLs and domain names its own
 * way, even with the same ICU) whose Unicode and ICU are one of the app's pairs. A Node built without Intl is none. */
export function appKnowsThisNode(versions: NodeJS.ProcessVersions = process.versions): boolean {
  return versions.node.split(".")[0] === "24" && versions.icu !== undefined && NODE_TABLES[versions.unicode ?? ""] === versions.icu;
}

/** The tz and ICU versions this process's Date and Intl follow: the app compares local-time schedules only while they
 * are the ones its zone rules were written under (be/app/src/clinicle_app/core/jstime.py). */
export function zoneRules(versions: NodeJS.ProcessVersions = process.versions): { tz?: string; icu?: string } {
  return { tz: versions.tz, icu: versions.icu };
}

export function childEnvironment(env: NodeJS.ProcessEnv, dataDir: string, appDir: string, execArgv: readonly string[] = process.execArgv): NodeJS.ProcessEnv {
  // Deliberately small: no credential, token or other OMB_* setting of this server reaches the child. A proxy address
  // may carry a user name and password; it goes only where this server would send it anyway.
  const out: NodeJS.ProcessEnv = {
    OMB_DATA_DIR: dataDir,
    PYTHONPATH: join(appDir, "src"),
    PYTHONUNBUFFERED: "1",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const key of CHILD_ENV_KEYS) if (env[key]) out[key] = env[key];
  for (const key of CHILD_SWITCH_KEYS) if (env[key] !== undefined) out[key] = env[key];
  // A sealed test run's switch, never a real run's: the app's Knowledge Base writes wait where the test says
  // (be/app/src/clinicle_app/knowledgebase/writer.py pause_points).
  if (env.OMB_TEST_SEALED_PATH === "1" && env.OMB_TEST_KB_WRITE_PAUSE === "1") out.OMB_TEST_KB_WRITE_PAUSE = "1";
  if (usesEnvProxy(env, execArgv)) {
    out.NODE_USE_ENV_PROXY = "1";
    // Present but empty still counts in undici (`??`), so an empty value is handed on too.
    for (const key of PROXY_ENV_KEYS) if (env[key] !== undefined) out[key] = env[key];
  }
  return out;
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (exited(child) || !child.pid) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { child.off("exit", done); resolve(false); }, ms);
    function done() { clearTimeout(timer); resolve(true); }
    child.once("exit", done);
  });
}

export function startPythonSidecar(options: SidecarOptions): PythonSidecar {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.warn(line));
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const backoff = options.backoffMs ?? RESTART_BACKOFF_MS;
  const livenessMs = options.livenessMs ?? LIVENESS_INTERVAL_MS;
  const livenessMisses = options.livenessMisses ?? LIVENESS_MISSES;
  const versions = options.versions ?? process.versions;
  const { dir, host, temporaryDir } = socketLocation(options.dataDir);
  const file = options.command?.file ?? options.settings.python;
  const args = [...(options.command?.args ?? ["-m", "clinicle_app"]), dataDirArgument(options.dataDir)];

  /** The current launch's socket (launch below runs at once, so there always is one). */
  let socket = "";
  let status: PythonAppStatus = "starting";
  let child: ChildProcess | null = null;
  let key: Buffer | null = null;
  let closing = false;
  let attempt = 0;
  let readyAt = 0;
  let restartTimer: NodeJS.Timeout | null = null;
  const waiters = new Set<(ready: boolean) => void>();
  const readyListeners: Array<() => void> = [];
  // Each waiter removes itself; a Set iterates safely past entries deleted behind it.
  const settleWaiters = (ready: boolean) => { for (const waiter of waiters) waiter(ready); };

  const launch = () => {
    restartTimer = null;
    if (closing) return;
    status = attempt === 0 ? "starting" : "restarting";
    const launchKey = randomBytes(32);
    // A socket of this launch's own: an earlier launch's child never answers on it.
    const launchedSocket = launchSocket(dir);
    socket = launchedSocket;
    let ready = false;
    const proc = spawn(file, [...args], {
      cwd: options.settings.appDir,
      // The app's tables are named only for a Node it knows: it refuses to import any other (core/nodetables.py), and
      // then not even its own routes would be served.
      env: { ...childEnvironment(env, options.dataDir, options.settings.appDir), ...(appKnowsThisNode(versions) ? { CLINICLE_NODE_UNICODE: versions.unicode } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    child = proc;
    // Recorded while it runs, so a server started after this one died outright waits for it (waitForEarlierPythonApp).
    if (proc.pid !== undefined) {
      try { writeChildRecord(options.dataDir, proc.pid, [...args]); } catch (error) { log(`python-app: could not record the child (${error instanceof Error ? error.message : String(error)})`); }
    }
    proc.stdin?.on("error", () => { /* the child went away; its exit handler restarts it */ });
    proc.stdin?.write(`${JSON.stringify({ v: 1, key: launchKey.toString("hex"), socket: launchedSocket, host, mathLog: mathLogProbes(), ...zoneRules(versions), groups: options.groups ?? [], knowledgeWriter: options.knowledgeWriter ?? "here", platformWriter: options.platformWriter ?? "here", waitsOwner: options.waitsOwner ?? "here", webhooksOwner: options.webhooksOwner ?? "here", appEventsOwner: options.appEventsOwner ?? "here",
      ...(options.collation ? { collation: collationHandshake() } : {}), ...(options.vectors ? { vectors: { milvus: options.vectors.milvus } } : {}) })}\n`);
    // The liveness ping, from the ready line on: LIVENESS_MISSES missed in a row and the app is taken for hung, marked
    // not ready at once (groups fall back, shadows drop) and stopped, and the exit handler starts it again.
    let liveness: NodeJS.Timeout | null = null;
    const watch = () => {
      let misses = 0;
      let pinging = false;
      liveness = setInterval(() => {
        if (pinging || child !== proc || status !== "ready" || !key) return;
        pinging = true;
        void ping(launchedSocket, key, Math.max(10, Math.floor(livenessMs * 0.8))).then((live) => {
          pinging = false;
          if (child !== proc || closing) return;
          misses = live ? 0 : misses + 1;
          if (misses < livenessMisses) return;
          if (liveness) clearInterval(liveness);
          status = "restarting";
          key = null;
          log(`python-app: no answer to ${misses} liveness pings in a row; restarting it`);
          signalGroup(proc, "SIGKILL");
        });
      }, livenessMs);
      liveness.unref();
    };
    const readyTimer = setTimeout(() => {
      if (ready || exited(proc)) return;
      log(`python-app: not ready after ${readyTimeoutMs} ms; stopping it`);
      signalGroup(proc, "SIGKILL");
    }, readyTimeoutMs);
    readyTimer.unref();
    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on("line", (line) => {
        let message: unknown;
        try { message = JSON.parse(line); } catch { return; }
        if (ready || !message || typeof message !== "object" || (message as { ready?: unknown }).ready !== true) return;
        ready = true;
        clearTimeout(readyTimer);
        if (child !== proc || closing) return;
        key = launchKey;
        readyAt = Date.now();
        status = "ready";
        watch();
        settleWaiters(true);
        for (const listener of readyListeners) listener();
      });
    }
    if (proc.stderr) {
      createInterface({ input: proc.stderr }).on("line", (line) => log(`python-app: ${line.slice(0, LOG_LINE_MAX)}`));
    }
    let failure: string | null = null;
    let gone = false;
    const onGone = (code: number | null, signal: NodeJS.Signals | null) => {
      if (gone) return;
      gone = true;
      clearTimeout(readyTimer);
      if (liveness) clearInterval(liveness);
      if (child === proc) { child = null; key = null; }
      // It has exited: its record and its socket go with it.
      if (proc.pid !== undefined) forgetChildRecord(options.dataDir, proc.pid);
      rmSync(launchedSocket, { force: true });
      if (closing) { status = "stopped"; return; }
      if (readyAt && Date.now() - readyAt >= HEALTHY_UPTIME_MS) attempt = 0;
      readyAt = 0;
      const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 30_000;
      attempt += 1;
      status = "restarting";
      log(`python-app: ${failure ? `could not start (${failure})` : `exited (${signal ?? `code ${code}`})`}; restarting in ${delay} ms`);
      restartTimer = setTimeout(launch, delay);
      restartTimer.unref();
    };
    proc.on("exit", onGone);
    proc.on("error", (error) => {
      failure = error.message;
      // A spawn that failed (ENOENT, EACCES) has no pid and need not emit "exit": take the restart path here.
      if (proc.pid === undefined) onGone(null, null);
    });
  };

  launch();

  return {
    enabled: true,
    status: () => status,
    socketPath: () => socket,
    hostSocketPath: () => host,
    hostKey: () => (status === "ready" ? key : null),
    pid: () => child?.pid ?? null,
    sign(claims) {
      if (status !== "ready" || !key) throw new Error("the Python app is not ready");
      return signPrincipal(key, claims);
    },
    signInternal(claims) {
      if (status !== "ready" || !key) throw new Error("the Python app is not ready");
      return signInternalPrincipal(key, claims);
    },
    onReady: (listener) => { readyListeners.push(listener); },
    whenReady(timeoutMs) {
      if (status === "ready") return Promise.resolve(true);
      if (closing) return Promise.resolve(false);
      return new Promise((resolve) => {
        const finish = (ready: boolean) => { clearTimeout(timer); waiters.delete(finish); resolve(ready); };
        const timer = setTimeout(() => finish(false), timeoutMs);
        waiters.add(finish);
      });
    },
    async close() {
      if (closing) return;
      closing = true;
      if (restartTimer) clearTimeout(restartTimer);
      settleWaiters(false);
      const proc = child;
      key = null;
      if (proc && !exited(proc)) {
        proc.stdin?.end(); // the child's cue to stop
        if (!await waitForExit(proc, STOP_GRACE_MS)) {
          signalGroup(proc, "SIGTERM");
          if (!await waitForExit(proc, KILL_GRACE_MS)) {
            signalGroup(proc, "SIGKILL");
            await waitForExit(proc, KILL_GRACE_MS);
          }
        }
      }
      status = "stopped";
      if (temporaryDir) rmSync(temporaryDir, { recursive: true, force: true });
    },
  };
}

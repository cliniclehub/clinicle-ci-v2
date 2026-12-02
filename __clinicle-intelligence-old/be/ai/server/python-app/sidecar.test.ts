import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { startedProcessRecord } from "../data-dir-lease.ts";
import { createPythonApp } from "./index.ts";
import { HOST_CONNECTIONS_MAX, HOST_KEEP_ALIVE_MS } from "./host.ts";
import { APP_SOCKET_IDLE_MS, appAgent, childEnvironment, COLLATION_PROBES, collationHandshake, dataDirArgument, EARLIER_APP_WAIT_MS, earlierAppAlive, LIVENESS_MISSES, MATH_LOG_PROBES, namesThePythonApp, pythonAppSettings, startPythonSidecar, usesEnvProxy, waitForEarlierPythonApp, zoneRules, type ChildRecord, type PythonSidecar } from "./sidecar.ts";

const FAKE = fileURLToPath(new URL("../testing/fake-python-app.mjs", import.meta.url));
const posix = process.platform !== "win32";

const open: PythonSidecar[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((sidecar) => sidecar.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  // Short on purpose: the socket goes inside it unless the path is too long for one.
  const dir = mkdtempSync(join(posix ? "/tmp" : tmpdir(), "omb-pyt-"));
  dirs.push(dir);
  return dir;
}

function start(mode: string, options: { readyTimeoutMs?: number; backoffMs?: number[]; dir?: string; livenessMs?: number; livenessMisses?: number; collation?: boolean } = {}) {
  const logs: string[] = [];
  const dir = options.dir ?? dataDir();
  const sidecar = startPythonSidecar({
    settings: { python: process.execPath, appDir: process.cwd() },
    dataDir: dir,
    command: { file: process.execPath, args: [FAKE, mode] },
    log: (line) => logs.push(line),
    readyTimeoutMs: options.readyTimeoutMs,
    backoffMs: options.backoffMs ?? [50, 50, 50],
    livenessMs: options.livenessMs,
    livenessMisses: options.livenessMisses,
    ...(options.collation ? { collation: true } : {}),
  });
  open.push(sidecar);
  return { sidecar, logs, dir };
}

function getVerify(socketPath: string, principal: string, path = "/verify"): Promise<{ verified: boolean; version: string | null; pid: number; claims: unknown; mathLog: unknown; zoneRules: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, headers: { "x-clinicle-principal": principal } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    req.on("error", reject);
    req.end();
  });
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const claims = { rid: "r1", iat: Date.now(), method: "GET", path: "/verify", auth: { kind: "loopback" as const, scopes: ["admin"] } };

describe("python app settings", () => {
  it("is off unless OMB_PYTHON_APP=1", () => {
    expect(pythonAppSettings({}).enabled).toBe(false);
    expect(pythonAppSettings({ OMB_PYTHON_APP: "true" }).enabled).toBe(false);
    expect(pythonAppSettings({ OMB_PYTHON_APP: "1" }, "linux").enabled).toBe(true);
  });

  it("refuses Windows with a reason instead of starting", () => {
    const settings = pythonAppSettings({ OMB_PYTHON_APP: "1" }, "win32");
    expect(settings.enabled).toBe(false);
    expect(settings.refusal).toMatch(/Unix socket/);
  });

  it("reads the interpreter, folder and route groups", () => {
    const settings = pythonAppSettings({ OMB_PYTHON_BIN: "/opt/py", OMB_PYTHON_APP_DIR: "/srv/app", OMB_PYTHON_ROUTES: " a, ,b " });
    expect(settings).toMatchObject({ python: "/opt/py", appDir: "/srv/app", routes: ["a", "b"] });
    expect(pythonAppSettings({ OMB_PYTHON_APP_DIR: "/nowhere" }).python).toBe("python3");
  });

  it("runs from a package only the folder OMB_PYTHON_APP_DIR names, and only a folder that is the Python app (security review)", () => {
    const repoApp = fileURLToPath(new URL("../../../app/", import.meta.url));
    expect(namesThePythonApp(repoApp)).toBe(true);
    // A package's bundle: the folder beside it is outside the package.
    const bundled = pythonAppSettings({ OMB_PYTHON_APP: "1" }, "linux", { bundled: true });
    expect(bundled).toMatchObject({ enabled: false, refusal: "a packaged server runs the Python app only from the folder OMB_PYTHON_APP_DIR names" });
    expect(pythonAppSettings({ OMB_PYTHON_APP: "1", OMB_PYTHON_APP_DIR: repoApp }, "linux", { bundled: true }).enabled).toBe(true);
    // A folder that is not the app, named or not, is never run.
    const other = dataDir();
    writeFileSync(join(other, "pyproject.toml"), "[project]\nname = \"something-else\"\n\n[tool.x]\nname = \"clinicle-app\"\n");
    for (const appDir of [other, join(other, "missing")]) {
      expect(pythonAppSettings({ OMB_PYTHON_APP: "1", OMB_PYTHON_APP_DIR: appDir }, "linux", { bundled: true })).toMatchObject({ enabled: false, refusal: `${appDir} is not the Python app's folder (its pyproject.toml does not name clinicle-app)` });
    }
    writeFileSync(join(other, "pyproject.toml"), "[project]\nname = 'clinicle-app'  # the app\n");
    expect(namesThePythonApp(other)).toBe(true);
    // From a checkout, the app beside the sources.
    expect(pythonAppSettings({ OMB_PYTHON_APP: "1" }, "linux").enabled).toBe(true);
  });

  it("stays off on a Team Cloud or a hosted workspace, with a reason, but in a sealed test run", () => {
    expect(pythonAppSettings({ OMB_PYTHON_APP: "1" }, "linux", { teamCloud: true })).toMatchObject({ enabled: false, refusal: "the Python app is not yet checked for a Team Cloud's members, so it stays off here" });
    expect(pythonAppSettings({ OMB_PYTHON_APP: "1" }, "linux", { hosted: true })).toMatchObject({ enabled: false, refusal: "the Python app is not yet checked for a hosted workspace's members, so it stays off here" });
    // A sealed test run (OMB_TEST_SEALED_PATH=1) runs the member matrix there.
    expect(pythonAppSettings({ OMB_PYTHON_APP: "1", OMB_TEST_SEALED_PATH: "1" }, "linux", { teamCloud: true }).enabled).toBe(true);
    // Off, nothing is checked or said.
    expect(pythonAppSettings({}, "linux", { teamCloud: true, bundled: true })).toEqual(expect.not.objectContaining({ refusal: expect.anything() }));
  });
});

describe("the connections to the python app", () => {
  it("are let go idle well before the app's own keep-alive closes them (cross-slice soak run)", () => {
    // Both were 5 s (Node's global agent, uvicorn's default): a request written as the app closed its connection was reset.
    const python = readFileSync(fileURLToPath(new URL("../../../app/src/clinicle_app/sidecar.py", import.meta.url)), "utf8");
    const keepAliveS = Number(/^KEEP_ALIVE_S: Final = (\d+)$/m.exec(python)?.[1]);
    expect(python).toContain("timeout_keep_alive=KEEP_ALIVE_S");
    expect(keepAliveS * 1_000).toBeGreaterThanOrEqual(APP_SOCKET_IDLE_MS * 5);
    const agent = appAgent as unknown as { options: { timeout?: number }; keepAlive: boolean };
    expect(agent.options.timeout).toBe(APP_SOCKET_IDLE_MS);
    expect(agent.keepAlive).toBe(true);
  });

  it("are let go by each side's client at least a second before the other side's server would close them", () => {
    const margin = 1_000;
    const sidecarPy = readFileSync(fileURLToPath(new URL("../../../app/src/clinicle_app/sidecar.py", import.meta.url)), "utf8");
    const keepAliveS = Number(/^KEEP_ALIVE_S: Final = (\d+)$/m.exec(sidecarPy)?.[1]);
    expect(APP_SOCKET_IDLE_MS + margin).toBeLessThanOrEqual(keepAliveS * 1_000);
    // The app's client of this server's host socket: fewer connections than it takes, each let go before it closes them.
    const hostPy = readFileSync(fileURLToPath(new URL("../../../app/src/clinicle_app/core/host.py", import.meta.url)), "utf8");
    const limits = /^_CONNECTIONS: Final = httpx\.Limits\(max_connections=(\d+), max_keepalive_connections=(\d+), keepalive_expiry=([\d.]+)\)$/m.exec(hostPy);
    expect(hostPy).toContain("httpx.AsyncHTTPTransport(uds=socket_path, limits=_CONNECTIONS)");
    expect(Number(limits?.[1])).toBeLessThanOrEqual(HOST_CONNECTIONS_MAX);
    expect(Number(limits?.[3]) * 1_000 + margin).toBeLessThanOrEqual(HOST_KEEP_ALIVE_MS);
    // A server killed outright leaves its app to end by itself: it does well within a new server's wait.
    const graceS = Number(/^PARENT_GONE_GRACE_S: Final = ([\d.]+)$/m.exec(sidecarPy)?.[1]);
    expect(graceS * 1_000 + margin).toBeLessThanOrEqual(EARLIER_APP_WAIT_MS);
  });
});

describe("python app child environment", () => {
  const server = {
    PATH: "/usr/bin", HOME: "/home/x", TZ: "UTC", ANTHROPIC_API_KEY: "sk-ant-secret", OMB_SESSION_SECRET: "s", OMB_PYTHON_ROUTES: "announcements",
    OMB_ENABLE_ANNOUNCEMENTS_FETCH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", DOCLING_ARTIFACTS_PATH: "/models", HTTPS_PROXY: "http://user:pass@proxy.example:3128", NO_PROXY: "", AWS_SECRET_ACCESS_KEY: "aws",
  };

  it("hands on the data folder, the platform basics and the switches a ported route reads, and nothing else", () => {
    const env = childEnvironment(server, "/data", "/app", []);
    expect(env).toEqual({
      OMB_DATA_DIR: "/data", PYTHONPATH: join("/app", "src"), PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1",
      PATH: "/usr/bin", HOME: "/home/x", TZ: "UTC", OMB_ENABLE_ANNOUNCEMENTS_FETCH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", DOCLING_ARTIFACTS_PATH: "/models",
    });
  });

  it("hands on the proxy settings only while this server's own fetch uses them", () => {
    expect(childEnvironment({ ...server, NODE_USE_ENV_PROXY: "1" }, "/data", "/app", [])).toMatchObject({
      NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://user:pass@proxy.example:3128", NO_PROXY: "",
    });
    expect(childEnvironment(server, "/data", "/app", ["--use-env-proxy"])).toMatchObject({ NODE_USE_ENV_PROXY: "1" });
    expect(usesEnvProxy({ NODE_OPTIONS: "--max-old-space-size=4096 --use-env-proxy" }, [])).toBe(true);
    expect(usesEnvProxy({ NODE_USE_ENV_PROXY: "0" }, [])).toBe(false);
    // Every other spelling Node 24 takes: any value, _ for -, and a double-quoted word or part of one in NODE_OPTIONS.
    for (const options of [
      "--use-env-proxy=true", "--use-env-proxy=1", "--use-env-proxy=0", "--use_env_proxy", "--use_env-proxy=yes", '"--use-env-proxy"',
      '--use"-env"-proxy', '--title="a b" "--use-env-proxy=1"', '"--use-env-\\proxy"',
    ]) {
      expect(usesEnvProxy({ NODE_OPTIONS: options }, []), options).toBe(true);
      expect(usesEnvProxy({}, ["--use-env-proxy=1"])).toBe(true);
    }
    for (const options of ["--no-use-env-proxy", "--use-env-proxyx", "'--use-env-proxy'", '--title="x --use-env-proxy"']) {
      expect(usesEnvProxy({ NODE_OPTIONS: options }, []), options).toBe(false);
    }
    expect(childEnvironment(server, "/data", "/app", [])).not.toHaveProperty("HTTPS_PROXY");
  });
});

describe.runIf(posix)("python app child process", () => {
  it("hands over the key on stdin, so what it signs verifies in the child", async () => {
    const { sidecar } = start("happy");
    expect(await sidecar.whenReady(10_000)).toBe(true);
    expect(sidecar.status()).toBe("ready");
    expect(statSync(join(sidecar.socketPath(), "..")).mode & 0o777).toBe(0o700);
    const answer = await getVerify(sidecar.socketPath(), sidecar.sign(claims));
    expect(answer.verified).toBe(true);
    expect(answer.pid).toBe(sidecar.pid());
    expect(answer.claims).toEqual(claims);
  });

  it("hands over this process's own Math.log of each probe, so the app's port rounds as it does", async () => {
    const { sidecar } = start("happy");
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const answer = await getVerify(sidecar.socketPath(), sidecar.sign(claims));
    expect(answer.mathLog).toEqual(MATH_LOG_PROBES.map((x) => [x, Math.log(x)]));
    expect(MATH_LOG_PROBES.length).toBeGreaterThanOrEqual(8);
  });

  it("hands over the tz and ICU versions this process's time zones follow, so the app knows whether its rules are them", async () => {
    const { sidecar } = start("happy");
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const answer = await getVerify(sidecar.socketPath(), sidecar.sign(claims));
    expect(answer.zoneRules).toEqual([process.versions.tz, process.versions.icu]);
    expect(zoneRules({ ...process.versions, tz: undefined, icu: undefined } as never)).toEqual({ tz: undefined, icu: undefined });
  });

  it("hands over this process's default collation only while the grants are shadowed", async () => {
    const plain = start("happy");
    expect(await plain.sidecar.whenReady(10_000)).toBe(true);
    const without = await getVerify(plain.sidecar.socketPath(), plain.sidecar.sign(claims)) as unknown as { launch: { collation: unknown } };
    expect(without.launch).not.toHaveProperty("collation");
    const shadowing = start("happy", { collation: true });
    expect(await shadowing.sidecar.whenReady(10_000)).toBe(true);
    const handed = await getVerify(shadowing.sidecar.socketPath(), shadowing.sidecar.sign(claims)) as unknown as { launch: { collation: unknown } };
    expect(handed.launch.collation).toEqual(collationHandshake());
    const { locale, probes } = collationHandshake();
    expect(locale).toBe(new Intl.Collator().resolvedOptions().locale);
    expect(probes.map(([a, b]) => [a, b])).toEqual(COLLATION_PROBES);
    expect(probes.map(([a, b, sign]) => sign === Math.sign(a.localeCompare(b)))).not.toContain(false);
    expect(new Set(probes.map(([, , sign]) => sign))).toEqual(new Set([-1, 0, 1]));
  });

  it("refuses to sign while no child is ready", () => {
    const { sidecar } = start("never-ready", { readyTimeoutMs: 60_000 });
    expect(sidecar.status()).toBe("starting");
    expect(() => sidecar.sign(claims)).toThrow(/not ready/);
  });

  it("stops the child when closed, so nothing is left running", async () => {
    const { sidecar } = start("happy");
    await sidecar.whenReady(10_000);
    const pid = sidecar.pid()!;
    expect(alive(pid)).toBe(true);
    await sidecar.close();
    expect(sidecar.status()).toBe("stopped");
    expect(alive(pid)).toBe(false);
  });

  it("kills a child that ignores stdin's end and SIGTERM", async () => {
    const { sidecar } = start("stubborn");
    await sidecar.whenReady(10_000);
    const pid = sidecar.pid()!;
    await sidecar.close();
    expect(alive(pid)).toBe(false);
  }, 15_000);

  it("restarts a child that crashes, with a new key", async () => {
    const { sidecar, logs } = start("crash-after-ready");
    await sidecar.whenReady(10_000);
    const first = sidecar.pid();
    const firstHeader = sidecar.sign(claims);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await sidecar.whenReady(10_000)).toBe(true);
    expect(sidecar.pid()).not.toBe(first);
    expect(sidecar.sign(claims)).not.toBe(firstHeader);
    expect(logs.some((line) => /exited \(code 3\); restarting/.test(line))).toBe(true);
  });

  it("tells a listener of every child that becomes ready, a restarted one included", async () => {
    const { sidecar } = start("crash-after-ready");
    const seen: Array<{ status: string; pid: number | null }> = [];
    sidecar.onReady(() => seen.push({ status: sidecar.status(), pid: sidecar.pid() }));
    const deadline = Date.now() + 10_000;
    while (seen.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen.slice(0, 2).map((one) => one.status)).toEqual(["ready", "ready"]);
    expect(seen[0]!.pid).not.toBe(seen[1]!.pid);
  }, 15_000);

  it("kills a child that never says it is ready, then tries again", async () => {
    const { sidecar, logs } = start("never-ready", { readyTimeoutMs: 200 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(logs.some((line) => /not ready after 200 ms/.test(line))).toBe(true);
    expect(sidecar.status()).not.toBe("ready");
  });

  it("reports an interpreter that does not exist and keeps retrying without throwing", async () => {
    const logs: string[] = [];
    const sidecar = startPythonSidecar({
      settings: { python: "/nonexistent/python", appDir: process.cwd() }, dataDir: dataDir(),
      log: (line) => logs.push(line), backoffMs: [50],
    });
    open.push(sidecar);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sidecar.status()).toBe("restarting");
    expect(logs.some((line) => /could not start/.test(line))).toBe(true);
  });

  it("puts the socket under /tmp when the data folder is too long for one", async () => {
    const deep = join(dataDir(), "x".repeat(120));
    const { sidecar } = start("happy", { dir: deep });
    expect(sidecar.socketPath().startsWith("/tmp/omb-py-")).toBe(true);
    expect(await sidecar.whenReady(10_000)).toBe(true);
  });

  it("signs its own calls under a prefix of their own, which a forwarded request's never has", async () => {
    const { sidecar } = start("happy");
    expect(await sidecar.whenReady(10_000)).toBe(true);
    expect(await getVerify(sidecar.socketPath(), sidecar.sign(claims))).toMatchObject({ verified: true, version: "v1" });
    const own = sidecar.signInternal({ ...claims, rid: "r2" });
    expect(own.startsWith("s1.")).toBe(true);
    expect(await getVerify(sidecar.socketPath(), own)).toMatchObject({ verified: true, version: "s1" });
  });

  it("restarts a child that stops answering its liveness pings, taken for not ready at once (security review)", async () => {
    const { sidecar, logs } = start("hung", { livenessMs: 100, livenessMisses: 3 });
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const first = sidecar.pid()!;
    const deadline = Date.now() + 5_000;
    while (!logs.some((line) => line.includes("liveness pings")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logs).toContain("python-app: no answer to 3 liveness pings in a row; restarting it");
    // Until a new child is ready, groups fall back and shadows drop: nothing signs.
    expect(sidecar.status()).not.toBe("ready");
    expect(() => sidecar.sign(claims)).toThrow(/not ready/);
    expect(await sidecar.whenReady(10_000)).toBe(true);
    expect(sidecar.pid()).not.toBe(first);
    expect(alive(first)).toBe(false);
  }, 20_000);

  it("takes a child it restarts for its liveness for not ready the moment it decides, before the child has exited", async () => {
    const seen: Array<{ status: string; hostKey: boolean; signs: boolean }> = [];
    const signs = (sidecar: PythonSidecar) => { try { sidecar.sign(claims); return true; } catch { return false; } };
    const sidecar: PythonSidecar = startPythonSidecar({
      settings: { python: process.execPath, appDir: process.cwd() }, dataDir: dataDir(), command: { file: process.execPath, args: [FAKE, "hung"] },
      backoffMs: [50], livenessMs: 100, livenessMisses: 2,
      log: (line) => { if (line.includes("liveness pings")) seen.push({ status: sidecar.status(), hostKey: sidecar.hostKey() !== null, signs: signs(sidecar) }); },
    });
    open.push(sidecar);
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const deadline = Date.now() + 5_000;
    while (!seen.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen[0]).toEqual({ status: "restarting", hostKey: false, signs: false });
  }, 20_000);

  it("leaves a child alone that misses a ping now and then, but never LIVENESS_MISSES in a row", async () => {
    const { sidecar, logs } = start("flaky", { livenessMs: 60 });
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const first = sidecar.pid();
    const missed = () => logs.filter((line) => line.includes("left a liveness ping unanswered")).length;
    const deadline = Date.now() + 10_000;
    while (missed() < LIVENESS_MISSES * 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(missed()).toBeGreaterThanOrEqual(LIVENESS_MISSES * 2);
    expect(logs.filter((line) => line.includes("liveness pings"))).toEqual([]);
    expect([sidecar.pid(), sidecar.status()]).toEqual([first, "ready"]);
  }, 20_000);

  it("leaves a child that answers its liveness pings alone", async () => {
    const { sidecar, logs } = start("happy", { livenessMs: 40, livenessMisses: 2 });
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const first = sidecar.pid();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(sidecar.pid()).toBe(first);
    expect(sidecar.status()).toBe("ready");
    expect(logs.some((line) => line.includes("liveness"))).toBe(false);
  });

  it("never writes its record through a link planted where the record is written first", async () => {
    const dir = dataDir();
    mkdirSync(join(dir, "python-app"), { recursive: true, mode: 0o700 });
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(dir, "python-app", `child.json.${process.pid}.tmp`));
    const { sidecar, logs } = start("happy", { dir });
    expect(await sidecar.whenReady(10_000)).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(logs.some((line) => line.startsWith("python-app: could not record the child"))).toBe(true);
  });

  it("serves each launch on a socket of its own name, and removes a launch's socket and record once its child is gone", async () => {
    const { sidecar, dir } = start("crash-after-ready");
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const first = sidecar.socketPath();
    const firstPid = sidecar.pid()!;
    expect(first).toMatch(/\/python-app\/app-[0-9a-f]{8}\.sock$/);
    const record = JSON.parse(readFileSync(join(dir, "python-app", "child.json"), "utf8")) as { pid: number; args: string };
    expect(record).toMatchObject({ version: 1, pid: firstPid, args: `${FAKE} crash-after-ready ${dataDirArgument(dir)}` });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await sidecar.whenReady(10_000)).toBe(true);
    expect(sidecar.socketPath()).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect((JSON.parse(readFileSync(join(dir, "python-app", "child.json"), "utf8")) as { pid: number }).pid).toBe(sidecar.pid());
    await sidecar.close();
    expect(existsSync(join(dir, "python-app", "child.json"))).toBe(false);
  });
});

describe.runIf(posix)("a server starting beside an earlier server's Python app (4c design review)", () => {
  /** A process that ends by itself after `ms`, launched and recorded as the app of `launchedFor` would be (a group of
   * its own, its command line naming that folder), unless `detached` is false. */
  function earlier(dir: string, ms: number, recorded: { args?: string; start?: number; launchedFor?: string; detached?: boolean } = {}) {
    const script = `setTimeout(() => {}, ${ms})`;
    const argument = dataDirArgument(recorded.launchedFor ?? dir);
    const proc = spawn(process.execPath, ["-e", script, "--", argument], { detached: recorded.detached ?? true, stdio: "ignore" });
    const pid = proc.pid!;
    mkdirSync(join(dir, "python-app"), { recursive: true, mode: 0o700 });
    const record = { ...startedProcessRecord(pid), args: recorded.args ?? `-e ${script} -- ${argument}`, ...(recorded.start === undefined ? {} : { start: recorded.start }) };
    writeFileSync(join(dir, "python-app", "child.json"), JSON.stringify(record));
    writeFileSync(join(dir, "python-app", "app-0badf00d.sock"), "");
    writeFileSync(join(dir, "python-app", "host.sock"), "");
    const ended = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
    return { pid, ended, kill: () => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } };
  }

  it("does nothing without a record: the app was never on here", () => {
    const dir = dataDir();
    const started = Date.now();
    waitForEarlierPythonApp(dir);
    expect(Date.now() - started).toBeLessThan(200);
    expect(existsSync(join(dir, "python-app"))).toBe(false);
  });

  it("waits for that child to end by itself, then clears its record and sockets, never signalling it", async () => {
    const dir = dataDir();
    const { ended, kill } = earlier(dir, 800);
    try {
      const started = Date.now();
      waitForEarlierPythonApp(dir, { waitMs: 8_000 });
      expect(Date.now() - started).toBeGreaterThan(300);
      // It ended by itself (this test's own child, reaped once the event loop runs again).
      await ended;
      expect(readdirSync(join(dir, "python-app")).sort()).toEqual(["host.sock"]);
    } finally {
      kill();
    }
  });

  it("refuses to start while that child still runs past the wait", () => {
    const dir = dataDir();
    const { pid, kill } = earlier(dir, 30_000);
    try {
      expect(() => waitForEarlierPythonApp(dir, { waitMs: 300 })).toThrow(`python-app: the Python app of this data folder's previous server (process ${pid}) is still running; stop it (kill ${pid}) and start again`);
      expect(alive(pid)).toBe(true);
      expect(existsSync(join(dir, "python-app", "child.json"))).toBe(true);
    } finally {
      kill();
    }
  });

  it("takes a reused pid for no child: another program now running under it is not waited for", () => {
    const dir = dataDir();
    // Another command (as ps shows it), and on Linux another start time, than the record names.
    const { kill } = earlier(dir, 30_000, { args: "-m clinicle_app", start: 1 });
    try {
      const started = Date.now();
      waitForEarlierPythonApp(dir, { waitMs: 5_000 });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(existsSync(join(dir, "python-app", "child.json"))).toBe(false);
    } finally {
      kill();
    }
  });

  it("refuses to start on a record it cannot read", () => {
    const dir = dataDir();
    mkdirSync(join(dir, "python-app"), { recursive: true });
    writeFileSync(join(dir, "python-app", "child.json"), "{ torn");
    expect(() => waitForEarlierPythonApp(dir)).toThrow(/child\.json is unreadable/);
    // Nor one of another version, which is never taken for a child that is gone.
    writeFileSync(join(dir, "python-app", "child.json"), JSON.stringify({ version: 2, pid: process.pid }));
    expect(() => waitForEarlierPythonApp(dir)).toThrow(/child\.json is unreadable/);
  });

  it("opens only a regular file of this user's, never waits on one, and takes an empty one for none (security review)", () => {
    const dir = dataDir();
    const folder = join(dir, "python-app");
    mkdirSync(folder, { recursive: true });
    const record = join(folder, "child.json");
    const outcome = (setup: () => void) => {
      rmSync(record, { recursive: true, force: true });
      setup();
      const started = Date.now();
      try {
        waitForEarlierPythonApp(dir, { waitMs: 300 });
        return "started";
      } catch (error) {
        return (error as Error).message.replace(record, "child.json");
      } finally {
        expect(Date.now() - started).toBeLessThan(1_000);
      }
    };
    execFileSync("/usr/bin/mkfifo", [join(dir, "fifo")]);
    mkdirSync(join(dir, "folder"));
    // Written, then cut short by a power loss before its data reached the disk: no record, so nothing to wait for.
    expect(outcome(() => writeFileSync(record, ""))).toBe("started");
    const notAFile = "python-app: child.json is not a file; if no Clinicle Intelligence is running, delete it and start again";
    expect(outcome(() => execFileSync("/usr/bin/mkfifo", [record]))).toBe(notAFile);
    expect(outcome(() => symlinkSync(join(dir, "fifo"), record))).toBe(notAFile);
    expect(outcome(() => symlinkSync(join(dir, "nowhere.json"), record))).toBe(notAFile);
    expect(outcome(() => symlinkSync(join(dir, "folder"), record))).toBe(notAFile);
    expect(outcome(() => mkdirSync(record))).toBe(notAFile);
    expect(outcome(() => writeFileSync(record, " ".repeat(65 * 1024)))).toBe("python-app: child.json is unreadable; if no Clinicle Intelligence is running, delete it and start again");
    // Another user's file: as one of this user's own is seen by a process running as someone else.
    const uid = process.getuid!();
    const asAnother = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    try {
      expect(outcome(() => writeFileSync(record, JSON.stringify({ ...startedProcessRecord(process.pid), args: "" })))).toBe(
        "python-app: child.json is not this user's; if no Clinicle Intelligence is running, delete it and start again",
      );
    } finally {
      asAnother.mockRestore();
    }
    if (uid !== 0) {
      expect(outcome(() => writeFileSync(record, JSON.stringify({ ...startedProcessRecord(process.pid), args: "" }), { mode: 0o000 }))).toBe(
        "python-app: cannot read child.json; refusing to start beside a Python app that may still run",
      );
      chmodSync(record, 0o600);
    }
  });

  it("takes neither another data folder's app nor a process that is no group of its own for this folder's (security review)", () => {
    const dir = dataDir();
    for (const recorded of [{ launchedFor: dataDir() }, { detached: false }]) {
      const { kill } = earlier(dir, 30_000, recorded);
      try {
        const started = Date.now();
        waitForEarlierPythonApp(dir, { waitMs: 5_000 });
        expect(Date.now() - started, JSON.stringify(recorded)).toBeLessThan(2_000);
        expect(existsSync(join(dir, "python-app", "child.json"))).toBe(false);
      } finally {
        kill();
      }
    }
  });

  it("knows this folder's app by the folder itself: through a case variant of its path, a link, or a new name (security review)", () => {
    const parent = dataDir();
    const dir = join(parent, "Data");
    mkdirSync(dir);
    const { pid, kill } = earlier(dir, 30_000);
    const record = readFileSync(join(dir, "python-app", "child.json"), "utf8");
    const still = `python-app: the Python app of this data folder's previous server (process ${pid}) is still running; stop it (kill ${pid}) and start again`;
    try {
      const ways = [join(parent, "link")];
      symlinkSync(dir, ways[0]!);
      // A case-insensitive volume (macOS's default) opens the folder by a case variant of its name too.
      if (existsSync(join(parent, "DATA"))) ways.push(join(parent, "DATA"));
      for (const way of ways) expect(() => waitForEarlierPythonApp(way, { waitMs: 200 }), way).toThrow(still);
      const moved = join(parent, "Moved");
      renameSync(dir, moved);
      writeFileSync(join(moved, "python-app", "child.json"), record);
      expect(() => waitForEarlierPythonApp(moved, { waitMs: 200 })).toThrow(still);
      expect(dataDirArgument(moved)).not.toBe(dataDirArgument(dataDir()));
    } finally {
      kill();
    }
  });

  it("reads only the file it checked, never waiting on what took its name meanwhile (security review)", () => {
    // In a process of its own, so that a FIFO opened to wait holds up only that process.
    const sidecarModule = fileURLToPath(new URL("./sidecar.ts", import.meta.url));
    const dir = dataDir();
    const script = `
      import { lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
      import { execFileSync } from "node:child_process";
      import { join } from "node:path";
      const { openedChildRecord } = await import(${JSON.stringify(sidecarModule)});
      const dir = ${JSON.stringify(dir)};
      const name = join(dir, "child.json");
      const outcomes = {};
      for (const [swap, put] of [
        ["a FIFO", () => execFileSync("/usr/bin/mkfifo", [name])],
        ["a link to another record", () => { writeFileSync(join(dir, "other"), "{}"); symlinkSync(join(dir, "other"), name); }],
        ["another record", () => { writeFileSync(join(dir, "another"), "{}"); renameSync(join(dir, "another"), name); }],
      ]) {
        rmSync(name, { force: true });
        writeFileSync(name, "{}");
        const seen = lstatSync(name);
        rmSync(name);
        put();
        try { outcomes[swap] = "read " + openedChildRecord(name, seen); } catch (error) { outcomes[swap] = error.message.replace(name, "child.json"); }
      }
      console.log(JSON.stringify(outcomes));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 8_000 });
    expect(run.error, run.stderr).toBeUndefined();
    const changed = "python-app: child.json changed while it was read; if no Clinicle Intelligence is running, delete it and start again";
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1)!)).toEqual({
      "a FIFO": changed,
      "a link to another record": "python-app: cannot read child.json; refusing to start beside a Python app that may still run",
      "another record": changed,
    });
  });

  it("takes a process whose command line it cannot read for this folder's app, and waits for it", () => {
    const dir = dataDir();
    const record: ChildRecord = { ...startedProcessRecord(process.pid), args: "" };
    const ours = { group: process.pid, args: ["node", dataDirArgument(dir)] };
    expect(earlierAppAlive(record, dir, () => ours)).toBe(true);
    expect(earlierAppAlive(record, dir, () => { throw new Error("ps: operation not permitted"); })).toBe(true);
    expect(earlierAppAlive(record, dir, () => null)).toBe(false);
    expect(earlierAppAlive(record, dir, () => ({ ...ours, group: process.pid + 1 }))).toBe(false);
    expect(earlierAppAlive(record, dir, () => ({ ...ours, args: ["node", dataDirArgument(dataDir())] }))).toBe(false);
  });

  it("is never read while the app is off, so it can hold up no start then (rollback is a flag)", () => {
    const dir = dataDir();
    mkdirSync(join(dir, "python-app"), { recursive: true });
    execFileSync("/usr/bin/mkfifo", [join(dir, "python-app", "child.json")]);
    expect(createPythonApp({ dataDir: dir, env: {}, log: () => {} }).sidecar).toBeNull();
    // On, it is checked before anything is launched.
    expect(() => createPythonApp({ dataDir: dir, env: { OMB_PYTHON_APP: "1" }, log: () => {} })).toThrow(/child\.json is not a file/);
  });

  it("waits for a child a real sidecar recorded, and goes on once it is gone", async () => {
    const { sidecar, dir } = start("happy");
    expect(await sidecar.whenReady(10_000)).toBe(true);
    const pid = sidecar.pid()!;
    expect(() => waitForEarlierPythonApp(dir, { waitMs: 200 })).toThrow(`(process ${pid})`);
    const record = readFileSync(join(dir, "python-app", "child.json"), "utf8");
    await sidecar.close();
    // As if the server had been killed and its record left behind: the child is gone, so the record is cleared.
    writeFileSync(join(dir, "python-app", "child.json"), record);
    waitForEarlierPythonApp(dir, { waitMs: 200 });
    expect(existsSync(join(dir, "python-app", "child.json"))).toBe(false);
  });
});

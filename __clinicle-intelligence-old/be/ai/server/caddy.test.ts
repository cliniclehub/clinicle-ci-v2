import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, get, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CADDY_ASSETS, CADDY_VERSION, caddyfileFor, ensureCaddy, normalizeDomainOption, pinnedCaddyPath, portPermissionRefused, resolveCaddyBinary, startCaddy } from "./caddy.ts";
import { caddySite } from "./fleet.ts";
import { PROXY_SECRET_HEADER, proxySecretFile } from "./proxy-secret.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const posix = process.platform !== "win32";

describe("the managed Caddy", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-caddy-"));
  });
  afterEach(() => removeTempDir(dir));

  it("pins one release per platform with a sha512 from the release's checksums", () => {
    for (const [target, asset] of Object.entries(CADDY_ASSETS)) {
      expect(asset.name).toContain(CADDY_VERSION);
      expect(asset.sha512, target).toMatch(/^[0-9a-f]{128}$/);
    }
    expect(pinnedCaddyPath(dir, "linux", "x64")).toBe(join(dir, "caddy", `${CADDY_VERSION}-linux-x64`, "caddy"));
  });

  it("writes the Docker stack's Caddyfile with this server's ports and no admin API", () => {
    const file = caddyfileFor({ domain: "maus.example.com", appPort: 18799, webhookPort: 18800 });
    expect(file).toContain("maus.example.com {");
    expect(file).toContain("reverse_proxy 127.0.0.1:18799");
    expect(file).toContain("handle /hooks/*");
    expect(file).toContain("reverse_proxy 127.0.0.1:18800");
    expect(file).toContain("flush_interval -1");
    expect(file).toContain("admin off");
  });

  it("has the app's proxy send this install's secret, and never the webhook one", () => {
    const secret = "s".repeat(43);
    const file = caddyfileFor({ domain: "maus.example.com", appPort: 18799, webhookPort: 18800, proxySecret: secret });
    expect(file).toContain(`reverse_proxy 127.0.0.1:18799 {\n\t\t\t# the server counts sign-in tries by the visitor only for a proxy that sends this\n\t\t\theader_up Proxy-Authorization ${secret}\n`);
    expect(file.split(secret)).toHaveLength(2);
    expect(caddyfileFor({ domain: "maus.example.com", appPort: 1, webhookPort: 2, proxySecret: null })).not.toContain("Proxy-Authorization");
  });

  it("resolves OMB_CADDY_PATH, then the pinned download, then PATH", () => {
    const pinned = pinnedCaddyPath(dir, "linux", "x64");
    const onPath = join(dir, "bin", "caddy");
    const exists = (p: string) => p === pinned || p === onPath || p === join(dir, "custom");
    expect(resolveCaddyBinary({ dataDir: dir, env: { OMB_CADDY_PATH: join(dir, "custom") }, platform: "linux", arch: "x64", exists })).toBe(join(dir, "custom"));
    expect(resolveCaddyBinary({ dataDir: dir, env: { OMB_CADDY_PATH: "relative/caddy" }, platform: "linux", arch: "x64", exists })).toBeNull();
    expect(resolveCaddyBinary({ dataDir: dir, env: { PATH: join(dir, "bin") }, platform: "linux", arch: "x64", exists })).toBe(pinned);
    expect(resolveCaddyBinary({ dataDir: join(dir, "elsewhere"), env: { PATH: join(dir, "bin") }, platform: "linux", arch: "x64", exists })).toBe(onPath);
    expect(resolveCaddyBinary({ dataDir: join(dir, "elsewhere"), env: { PATH: "" }, platform: "linux", arch: "x64", exists })).toBeNull();
  });

  it("takes a bare public hostname for --domain", () => {
    expect(normalizeDomainOption(" HTTPS://Maus.Example.com/ ")).toBe("maus.example.com");
    expect(normalizeDomainOption("maus.example.com:443")).toEqual({ error: expect.stringContaining("bare hostname") });
    expect(normalizeDomainOption("localhost")).toEqual({ error: expect.stringContaining("bare hostname") });
    expect(normalizeDomainOption("box.internal")).toEqual({ error: expect.stringContaining("public domain") });
    expect(normalizeDomainOption("nodots")).toEqual({ error: expect.stringContaining("bare hostname") });
  });

  it.skipIf(!posix)("downloads a pinned archive once, verifies its digest, and extracts the binary", async () => {
    const src = join(dir, "src");
    mkdirSync(src);
    writeFileSync(join(src, "caddy"), "#!/bin/sh\necho fake caddy\n", { mode: 0o755 });
    const archive = join(dir, "caddy_test_linux_amd64.tar.gz");
    expect(spawnSync("tar", ["-czf", archive, "-C", src, "caddy"]).status).toBe(0);
    const bytes = readFileSync(archive);
    const sha512 = createHash("sha512").update(bytes).digest("hex");
    let fetched = 0;
    const fetchImpl = (async () => {
      fetched += 1;
      return new Response(bytes, { status: 200 });
    }) as unknown as typeof fetch;
    const dataDir = join(dir, "data");
    const binary = await ensureCaddy({ dataDir, env: { PATH: "" }, platform: "linux", arch: "x64", asset: { name: "caddy_test_linux_amd64.tar.gz", sha512, url: "https://stub.invalid/caddy.tgz" }, fetchImpl });
    expect(binary).toBe(pinnedCaddyPath(dataDir, "linux", "x64"));
    expect(existsSync(binary)).toBe(true);
    expect(statSync(binary).mode & 0o111).not.toBe(0);
    expect(fetched).toBe(1);
    expect(await ensureCaddy({ dataDir, env: { PATH: "" }, platform: "linux", arch: "x64", fetchImpl })).toBe(binary);
    expect(fetched).toBe(1);
    const other = join(dir, "data2");
    await expect(ensureCaddy({ dataDir: other, env: { PATH: "" }, platform: "linux", arch: "x64", asset: { name: "caddy_test_linux_amd64.tar.gz", sha512: "0".repeat(128), url: "https://stub.invalid/x" }, fetchImpl })).rejects.toThrow(/SHA-512/);
    expect(existsSync(pinnedCaddyPath(other, "linux", "x64"))).toBe(false);
  });

  it.skipIf(!posix)("runs Caddy with the written Caddyfile and stops it; a port refusal becomes the privilege hint", async () => {
    const fake = join(dir, "fake-caddy");
    writeFileSync(fake, `#!/bin/sh\necho "$@" > "${join(dir, "args.txt")}"\nexec sleep 300\n`, { mode: 0o755 });
    chmodSync(fake, 0o755);
    const secret = "k".repeat(43);
    mkdirSync(join(dir, "proxy"));
    writeFileSync(proxySecretFile(dir), secret);
    mkdirSync(join(dir, "caddy"), { recursive: true });
    writeFileSync(join(dir, "caddy", "Caddyfile"), "old", { mode: 0o644 });
    const lines: string[] = [];
    const running = await startCaddy({ binary: fake, dataDir: dir, domain: "maus.example.com", appPort: 18799, webhookPort: 18800, settleMs: 300, log: (line) => lines.push(line) });
    try {
      // the stand-in writes its arguments from a shell that may start slowly under load
      await expect.poll(() => existsSync(join(dir, "args.txt")), { timeout: 5_000 }).toBe(true);
      expect(readFileSync(join(dir, "args.txt"), "utf8").trim()).toBe(`run --config ${running.configFile} --adapter caddyfile`);
      expect(readFileSync(running.configFile, "utf8")).toContain("reverse_proxy 127.0.0.1:18799");
      expect(statSync(running.configFile).mode & 0o077).toBe(0);
      expect(readFileSync(running.configFile, "utf8")).toContain(`header_up Proxy-Authorization ${secret}`);
      expect(lines.join("\n")).not.toContain(secret);
      expect(lines.join("\n")).not.toContain("no proxy secret");
    } finally {
      await running.stop();
    }
    expect(await running.exited).not.toBeUndefined();

    const refusing = join(dir, "refusing-caddy");
    writeFileSync(refusing, "#!/bin/sh\necho 'Error: loading initial config: listen tcp :443: bind: permission denied' >&2\nexit 1\n", { mode: 0o755 });
    const unread: string[] = [];
    await expect(startCaddy({ binary: refusing, dataDir: join(dir, "d2"), domain: "maus.example.com", appPort: 1, webhookPort: 2, settleMs: 2000, log: (line) => unread.push(line) })).rejects.toThrow(/ports 80 and 443/);
    expect(unread.join("\n")).toContain(`no proxy secret in ${proxySecretFile(join(dir, "d2"))}`);
    expect(portPermissionRefused("listen tcp :443: bind: permission denied")).toBe(true);
    expect(portPermissionRefused("some other error")).toBe(false);
  });
});

// A real Caddy (OMB_CADDY_BIN or one on the PATH; skipped when there is none). It logs a request it could not finish with
// the headers it forwarded, and hides only the credential ones: the secret must travel in one of those.
const realCaddy = process.env.OMB_CADDY_BIN || (spawnSync("caddy", ["version"], { stdio: "ignore" }).status === 0 ? spawnSync("which", ["caddy"], { encoding: "utf8" }).stdout.trim() : "");

describe.skipIf(!realCaddy || process.platform === "win32")("no Caddy config this repository writes puts the proxy secret in Caddy's log", () => {
  const secret = `LOGPROBE${"q".repeat(35)}`;
  let dir: string;
  let upstream: Server;
  let appPort: number;
  let received: IncomingHttpHeaders | undefined;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-caddy-log-"));
    mkdirSync(join(dir, "proxy"));
    writeFileSync(proxySecretFile(dir), secret);
    // An event stream that never ends, so a client that leaves aborts it mid-response.
    upstream = createServer((req, res) => {
      received = req.headers;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const timer = setInterval(() => res.write("data: x\n\n"), 10);
      res.on("close", () => clearInterval(timer));
    });
    appPort = await listening(upstream);
  });
  afterEach(async () => {
    upstream.closeAllConnections();
    upstream.close();
    await removeTempDir(dir);
  });

  const listening = async (server: Server) => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return (server.address() as AddressInfo).port;
  };
  const freePort = async () => {
    const spare = createServer();
    const port = await listening(spare);
    await new Promise((done) => spare.close(done));
    return port;
  };
  const leaveMidStream = (port: number) => new Promise<void>((done) => {
    const request = get({ host: "127.0.0.1", port, path: "/api/events", headers: { host: "home.example.test" }, agent: false }, (res) => {
      res.once("data", () => setTimeout(() => { request.destroy(); setTimeout(done, 20); }, 15));
      res.on("error", () => {});
    });
    request.on("error", () => done());
    request.setTimeout(1_000, () => { request.destroy(); done(); });
  });
  /** Clients leave until Caddy has logged one of them; what it logged must not hold the secret. */
  const expectSecretNotLogged = async (port: number, log: () => string) => {
    await expect.poll(async () => { await leaveMidStream(port); return /aborting with incomplete response/.test(log()); }, { timeout: 30_000, interval: 10 }).toBe(true);
    expect(received?.[PROXY_SECRET_HEADER], "the app is still told").toBe(secret);
    expect(log()).not.toContain(secret.slice(0, 12));
  };
  const withCaddy = async (caddyfile: string, env: Record<string, string>, use: (log: () => string) => Promise<void>) => {
    writeFileSync(join(dir, "Caddyfile"), caddyfile);
    const caddy = spawn(realCaddy, ["run", "--config", join(dir, "Caddyfile"), "--adapter", "caddyfile"], { env: { PATH: "/usr/bin:/bin", HOME: dir, XDG_DATA_HOME: join(dir, "data"), XDG_CONFIG_HOME: join(dir, "config"), ...env } });
    let log = "";
    caddy.stdout.on("data", (chunk) => (log += chunk));
    caddy.stderr.on("data", (chunk) => (log += chunk));
    const exited = new Promise((done) => caddy.once("exit", done));
    try {
      await use(() => log);
    } finally {
      caddy.kill("SIGTERM");
      await exited;
    }
  };
  const deploy = (file: string) => readFileSync(join(import.meta.dirname, "../../../devops/deploy", file), "utf8");

  it("serve --domain", async () => {
    const port = await freePort();
    const lines: string[] = [];
    const running = await startCaddy({ binary: realCaddy, dataDir: dir, domain: `http://:${port}`, appPort, webhookPort: 9, log: (line) => lines.push(line), settleMs: 1_000 });
    try {
      await expectSecretNotLogged(port, () => lines.join("\n"));
    } finally {
      await running.stop();
    }
  }, 60_000);

  it("a fleet's site", async () => {
    const port = await freePort();
    const site = caddySite({ host: `http://:${port}`, port: appPort, webhookPort: 9, status: "running" }, secret);
    await withCaddy(`{\n\tadmin off\n\tauto_https off\n}\n${site}`, {}, (log) => expectSecretNotLogged(port, log));
  }, 60_000);

  it("Podman's Caddyfile", async () => {
    const port = await freePort();
    const caddyfile = deploy("podman/Caddyfile").replace("/run/omb-proxy/secret", proxySecretFile(dir));
    await withCaddy(caddyfile, { OMB_HTTP_PORT: String(port), OMB_PORT: String(appPort) }, (log) => expectSecretNotLogged(port, log));
  }, 60_000);

  it("the Cloud home edge's routes", async () => {
    const port = await freePort();
    writeFileSync(join(dir, "edge-routes.caddy"), deploy("fly/edge-routes.caddy").replaceAll("127.0.0.1:8799", `127.0.0.1:${appPort}`));
    await withCaddy(`{\n\tadmin off\n\tauto_https off\n}\n:${port} {\n\tbind 127.0.0.1\n\timport edge-routes.caddy\n}\n`,
      { OMB_CLOUD_EDGE_PROXY_SECRET_FILE: proxySecretFile(dir), OMB_CLOUD_PUBLIC_HOST: "home.example.test" }, (log) => expectSecretNotLogged(port, log));
  }, 60_000);
});

// A stand-in for `python -m clinicle_app` that speaks its child protocol (be/app/src/clinicle_app/sidecar.py), so
// python-app/sidecar.test.ts can check the server's side without a Python install. Mode is the first argument:
//   happy            handshake, serve the socket, print the ready line, exit when stdin ends
//   never-ready      read the handshake, then say nothing
//   crash-after-ready  ready, then exit 3 after 150 ms
//   stubborn         ready, but ignore stdin's end and SIGTERM (only SIGKILL stops it)
//   hung             ready, then answers nothing (a stuck event loop), though it still exits when stdin ends
//   flaky            ready, then leaves every other liveness ping unanswered, saying so on stderr
//   ask-then-drop    ready; a forwarded request is answered by nothing but Ask's begin, asked on the host socket, after
//                    which its connection is dropped (an app that died mid-answer)
// The socket answers GET /verify with whether the principal header verifies against the handshake key (a forwarded
// request's `v1.` or this server's own `s1.`, each under its own prefix), and every other path the same way.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";
import { unlinkSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "happy";
const lines = createInterface({ input: process.stdin });
let handshake = null;

lines.once("line", (line) => {
  handshake = JSON.parse(line);
  if (mode === "never-ready") return;
  const key = Buffer.from(handshake.key, "hex");
  try { unlinkSync(handshake.socket); } catch {}
  let pings = 0;
  const server = createServer((req, res) => {
    if (mode === "hung") return;
    if (mode === "flaky" && req.url === "/internal/live" && pings++ % 2 === 0) {
      process.stderr.write("left a liveness ping unanswered\n");
      return;
    }
    const [version, payload, mac] = String(req.headers["x-clinicle-principal"] ?? "").split(".");
    const expected = createHmac("sha256", key).update(`${version}.${payload}`).digest();
    const given = Buffer.from(mac ?? "", "base64url");
    const verified = (version === "v1" || version === "s1") && given.length === expected.length && timingSafeEqual(given, expected);
    if (mode === "ask-then-drop" && verified && version === "v1") {
      const { rid } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      askHost(key, rid, "/v1/kb-ask-begin", "{}", () => req.socket.destroy());
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ verified, version: verified ? version : null, path: req.url, pid: process.pid, claims: verified ? JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) : null, mathLog: handshake.mathLog ?? null, zoneRules: [handshake.tz ?? null, handshake.icu ?? null], nodeUnicode: process.env.CLINICLE_NODE_UNICODE ?? null, socket: handshake.socket, launch: { groups: handshake.groups ?? null, knowledgeWriter: handshake.knowledgeWriter ?? null, ...(handshake.collation ? { collation: handshake.collation } : {}) } }));
  });
  server.listen(handshake.socket, () => {
    process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid, version: "fake" })}\n`);
    if (mode === "crash-after-ready") setTimeout(() => process.exit(3), 150);
  });
});

/** A question on the host socket for request `rid`, signed as host.ts signHostRequest signs one; `then` once answered. */
function askHost(key, rid, path, body, then) {
  const payload = Buffer.from(JSON.stringify({ rid, nonce: randomBytes(12).toString("base64url"), iat: Date.now(), path, body: createHash("sha256").update(body).digest("base64url") })).toString("base64url");
  const mac = createHmac("sha256", key).update(`host-v1.${payload}`).digest("base64url");
  const asked = request({ socketPath: handshake.host, path, method: "POST", headers: { "content-type": "application/json", "x-clinicle-host": `v1.${payload}.${mac}` } }, (res) => {
    res.resume();
    res.on("end", then);
  });
  asked.on("error", then);
  asked.end(body);
}

if (mode === "stubborn") process.on("SIGTERM", () => {});
lines.on("close", () => {
  if (mode === "stubborn") return;
  process.exit(0);
});

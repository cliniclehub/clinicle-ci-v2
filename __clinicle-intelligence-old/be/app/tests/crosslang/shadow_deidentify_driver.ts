// Runs the Node server's own deidentify with the shadow on and a held secret whose scrubber lists its values, as the
// server's do, and prints each comparison the shadow sent (test_deidentify_parity.py sends the texts on stdin).
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { deidentify } from "../../../ai/server/data-protection/deidentify.ts";
import { createShadow } from "../../../ai/server/python-app/shadow.ts";
import { setShadowHook } from "../../../ai/server/shadow-hook.ts";
import { addHeldSecretScrubber, maskHeld } from "../../../ai/shared/redact.ts";

const request = JSON.parse(readFileSync(0, "utf8")) as { held: string[]; texts: string[] };
const texts = { forms: request.held };
addHeldSecretScrubber((text) => maskHeld(text, [texts]), () => ({ generation: 1, holds: true, forms: texts.forms }), () => texts);

const sent: unknown[] = [];
const socketPath = join(process.env.HOME!, "app.sock");
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    sent.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ match: true, differs: [] }));
  });
});
await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
const shadow = createShadow({
  sidecar: { status: () => "ready", socketPath: () => socketPath, signInternal: () => "principal", whenReady: async () => true },
  libraries: ["deidentify"],
  log: () => {},
});
setShadowHook(shadow.hook);
for (const text of request.texts) {
  deidentify(text);
  await shadow.settled();
}
server.closeAllConnections();
server.close();
process.stdout.write(JSON.stringify(sent));

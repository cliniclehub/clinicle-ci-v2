// The fake relay reads a command whose Arabic text is split across two body chunks as the text that was sent.
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { FakeRelay } from "./fake-relay.ts";

let relay: FakeRelay | undefined;
afterEach(async () => { await relay?.close(); relay = undefined; });

it("decodes a command's body once, so a character split across chunks survives", async () => {
  relay = await new FakeRelay().start();
  const bytes = Buffer.from(JSON.stringify({ action: "keyboard", subaction: "insertText", text: "مرحبا" }), "utf8");
  const cut = bytes.indexOf(Buffer.from("مرحبا", "utf8")) + 1;
  const status = await new Promise<number>((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port: relay!.port, path: "/api/command", method: "POST",
      headers: { origin: `http://127.0.0.1:${relay!.port}`, "content-type": "application/json", "content-length": bytes.length } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    sent.on("error", reject);
    sent.write(bytes.subarray(0, cut));
    void delay(50).then(() => sent.end(bytes.subarray(cut)));
  });
  expect(status).toBe(200);
  expect(relay.typed).toEqual(["مرحبا"]);
});

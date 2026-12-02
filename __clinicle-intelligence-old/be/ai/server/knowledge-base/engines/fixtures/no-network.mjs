// Loaded with --import into the document process (and so into its threads) by ts.test.ts: notes each thread it runs in,
// and every attempt to reach the network, in the file named by its `log` query.
import { appendFileSync } from "node:fs";
import dns from "node:dns";
import net from "node:net";
import { isMainThread } from "node:worker_threads";

const log = new URL(import.meta.url).searchParams.get("log");
const note = (line) => appendFileSync(log, `${line}\n`);
note(isMainThread ? "main" : "thread");

const deny = (what) => function denied() {
  note(what);
  throw new Error(`${what} is not allowed while reading a document`);
};
net.Socket.prototype.connect = deny("connect");
dns.lookup = deny("lookup");
dns.promises.lookup = deny("lookup");

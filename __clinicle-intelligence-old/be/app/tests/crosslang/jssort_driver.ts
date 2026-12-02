// Sorts what test_jssort_parity.py sends with V8's own Array.prototype.sort and prints the orders, so the Python port of
// V8's TimSort (core/jssort.py) can be compared on comparators that contradict themselves.
import { readFileSync } from "node:fs";

type Case =
  | { kind: "hash"; items: number[]; a: number; b: number; c: number }
  | { kind: "ties"; items: number[]; width: number }
  | { kind: "trace"; items: Array<{ startedAt: number; kind: "step" | "tool"; id: number }> };

const cases = JSON.parse(readFileSync(0, "utf8")) as Case[];
const out = cases.map((one) => {
  if (one.kind === "hash") return [...one.items].sort((x, y) => ((x * one.a + y * one.b + one.c) % 3) - 1);
  if (one.kind === "ties") return [...one.items].sort((x, y) => Math.floor(x / one.width) - Math.floor(y / one.width));
  return [...one.items].sort((a, b) => a.startedAt - b.startedAt || (a.kind === "step" ? -1 : 1)).map((item) => item.id);
});
process.stdout.write(JSON.stringify(out));

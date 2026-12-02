// test_concept_key.py: conceptKeyOf of one letter, every code point, between "a" and "b". Only the keys that are not
// "a_b" are written, so the answer stays small.
import { conceptKeyOf } from "../../../ai/server/agent-platform/semantic/registry.ts";

const keys: Record<number, string> = {};
for (let code = 0; code <= 0x10ffff; code++) {
  const key = conceptKeyOf(`a${String.fromCodePoint(code)}b`);
  if (key !== "a_b") keys[code] = key;
}
process.stdout.write(JSON.stringify(keys));

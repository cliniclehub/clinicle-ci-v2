// The search terms of a memory record or query: V1's `terms` (v1 be/ai/server/knowledge-base/retrieval.ts:8,20), the one
// function the memory gateway uses from V1's Knowledge Base retrieval, which V2 does not otherwise have.
import { cjkTokenParts } from "../cjk-search.ts";

const STOP = new Set("a an the of at on or and in is are be do does can could may must will would should was were to for from with by who what when where why how which it my me please el la los las de del en y o un una es son que cual quien cuando como por para con في من ما هل كيف متى كم أين على عن إلى".split(" "));

export function terms(text: string): string[] {
  const normalized = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
  return (normalized.match(/[\p{L}\p{N}]+/gu) ?? []).flatMap((word) => {
    const { other, bigrams } = cjkTokenParts(word);
    return [...other, ...bigrams].filter((token) => !STOP.has(token));
  });
}

// Node's own normalize("NFD") and normalize("NFC"): of every code point (`all`, only those it changes, by code point),
// or of each text test_jsnormal.py sends, with terms()'s fold (NFD, marks removed, NFC) beside them.
import { readFileSync } from "node:fs";

if (process.argv[2] === "all") {
  const nfd: Record<number, string> = {};
  const nfc: Record<number, string> = {};
  for (let code = 0; code <= 0x10ffff; code += 1) {
    const char = code >= 0xd800 && code <= 0xdfff ? String.fromCharCode(code) : String.fromCodePoint(code);
    const decomposed = char.normalize("NFD");
    const composed = char.normalize("NFC");
    if (decomposed !== char) nfd[code] = decomposed;
    if (composed !== char) nfc[code] = composed;
  }
  process.stdout.write(JSON.stringify({ nfd, nfc }));
} else {
  const texts = JSON.parse(readFileSync(0, "utf8")) as string[];
  process.stdout.write(JSON.stringify(texts.map((text) => [text.normalize("NFD"), text.normalize("NFC"), text.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC")])));
}

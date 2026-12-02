// Node's own String.prototype.localeCompare over what test_collation_parity.py sends: every code point alone, sorted
// (`codePoints`), lists of strings sorted (`lists`), and pairs (`pairs`). A sorted list comes back as its order and
// the sign between each neighbour and the next, "<" or "=" (a ">" would be a sort that is not one). Also the ICU
// libraries this process loaded, so the test can tell whether the app opens the very same file.
import { readFileSync } from "node:fs";

interface Request { codePoints?: boolean; lists?: string[][]; pairs?: Array<[string, string]> }

const request = JSON.parse(readFileSync(0, "utf8")) as Request;
const signs = (sorted: readonly string[]) => sorted.slice(1).map((text, index) => (sorted[index]!.localeCompare(text) < 0 ? "<" : sorted[index]!.localeCompare(text) === 0 ? "=" : ">")).join("");

function sortedOrder(texts: readonly string[]): { order: number[]; signs: string } {
  const order = texts.map((_, index) => index).sort((a, b) => texts[a]!.localeCompare(texts[b]!));
  return { order, signs: signs(order.map((index) => texts[index]!)) };
}

const out: Record<string, unknown> = {
  versions: { icu: process.versions.icu, unicode: process.versions.unicode, cldr: process.versions.cldr, locale: new Intl.Collator().resolvedOptions().locale },
  libraries: ((process.report.getReport() as { sharedObjects?: string[] }).sharedObjects ?? []).filter((path) => /libicu(i18n|uc)\./u.test(path)),
};
if (request.codePoints) {
  const texts = Array.from({ length: 0x110000 }, (_, code) => String.fromCodePoint(code));
  const sorted = sortedOrder(texts);
  out.codePoints = { order: sorted.order, signs: sorted.signs };
}
if (request.lists) out.lists = request.lists.map(sortedOrder);
if (request.pairs) out.pairs = request.pairs.map(([a, b]) => Math.sign(a.localeCompare(b))).join(",");
process.stdout.write(JSON.stringify(out));

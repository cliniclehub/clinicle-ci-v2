// Runs the Node server's own arabicReadingOrder (knowledge-base/arabic-pdf.ts) over the texts
// test_kb_arabic_pdf_parity.py sends, each answer as JSON.stringify writes it.
import { readFileSync } from "node:fs";

import { arabicReadingOrder } from "../../../ai/server/knowledge-base/arabic-pdf.ts";

const texts = JSON.parse(readFileSync(0, "utf8")) as string[];
process.stdout.write(JSON.stringify(texts.map((text) => JSON.stringify(arabicReadingOrder(text)))));

// Node's own toLowerCase and toUpperCase of each text test_jscase.py sends.
import { readFileSync } from "node:fs";

const texts = JSON.parse(readFileSync(0, "utf8")) as string[];
process.stdout.write(JSON.stringify(texts.map((text) => [text.toLowerCase(), text.toUpperCase()])));

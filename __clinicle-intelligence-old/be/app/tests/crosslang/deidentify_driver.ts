// Runs the Node server's own deidentify (data-protection/deidentify.ts) over the cases test_deidentify_parity.py sends,
// over its own PHI_MATRIX, KEEP_MATRIX and NOT_REMOVED, and over the held-secret cases with a held secret registered.
// test_deidentify_linear_parity.py also sends texts for maskEmails and redactSecretsInText.
import { readFileSync } from "node:fs";

import { deidentify, maskEmails } from "../../../ai/server/data-protection/deidentify.ts";
import { KEEP_MATRIX, NOT_REMOVED, PHI_MATRIX } from "../../../ai/server/data-protection/deidentify-matrix.ts";
import { addHeldSecretScrubber, redactSecretsInText } from "../../../ai/shared/redact.ts";

interface Request { fuzz: string[]; held: string[]; heldCases: string[]; emails?: string[]; redact?: string[] }
const request = JSON.parse(readFileSync(0, "utf8")) as Request;

const matrix = [...PHI_MATRIX.map((row) => row.text), ...KEEP_MATRIX, ...NOT_REMOVED];
const out = {
  matrix: matrix.map((text) => ({ text, out: JSON.stringify(deidentify(text)) })),
  fuzz: request.fuzz.map((text) => JSON.stringify(deidentify(text))),
  held: [] as string[],
  emails: (request.emails ?? []).map((text) => {
    let count = 0;
    const masked = maskEmails(text, () => { count++; });
    return JSON.stringify([masked, count]);
  }),
  redact: (request.redact ?? []).map((text) => JSON.stringify(redactSecretsInText(text))),
};
addHeldSecretScrubber((text) => request.held.reduce((acc, secret) => acc.split(secret).join("\u2022".repeat(6)), text));
out.held = request.heldCases.map((text) => JSON.stringify(deidentify(text)));
process.stdout.write(JSON.stringify(out));

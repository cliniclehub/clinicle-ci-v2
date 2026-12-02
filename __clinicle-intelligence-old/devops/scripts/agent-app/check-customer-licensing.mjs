import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const studioMarkers = /clinicle-license-studio|license_sign_failed|encrypted_pem|BEGIN (?:ENCRYPTED |RSA |EC |OPENSSH )?PRIVATE KEY-----\r?\n[A-Za-z0-9+/]{16}/;

export function checkCustomerLicensing(directory) {
  for (const item of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const file = join(item.parentPath, item.name);
    assert(!/^(?:clinicle-license-studio(?:\.mjs)?|issue-license\.mjs|vendor-license\.mjs|signing-key\.pem|license-fixture\.test-helper\.[jt]s|[\w-]+\.license)$/i.test(item.name),
      `Vendor-only licensing input in customer artifacts: ${file}`);
    if (!item.isFile() || !/\.(?:[cm]?js|json|html|pem|key|ts)$/i.test(item.name)) continue;
    assert(!studioMarkers.test(readFileSync(file, "utf8")), `Vendor signing material in customer artifacts: ${file}`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  for (const directory of process.argv.slice(2)) checkCustomerLicensing(directory);
}

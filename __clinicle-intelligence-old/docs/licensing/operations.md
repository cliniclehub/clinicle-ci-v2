# Operating Clinicle Intelligence offline licensing

## Enable a development or acceptance installation

Licensing is opt-in. The feature is available on the on-premises Node service, with or without the Python sidecar. Hosted deployments continue to use their existing settings.

1. Install the customer build using the existing npm, server or container procedure. Sign-in is by email and password ([clinic account procedures](../../devops/docs/agent-app/teams.md)): the licence is managed by the clinic's owner (super admin) and by Clinicle support (`openmausbot platform add`). No other account can read or change it.
2. Obtain the vendor's revisioned **public** trust JSON over the approved offline channel. Verify the file's SHA-256 with the vendor over a separate authenticated channel before staging it. Keep both the trust file and the operator configuration out of the application workspace, with write access to the service operator only. They should be read-only to the application account. Use 0600 or 0640 where applicable and equivalent Windows ACLs. An empty trust file at revision 1 can be used to export the first activation request.
3. Set `CLINICLE_LICENSING_CONFIG` to the absolute path of the following JSON. For containers, configure it in the server service and mount both JSON files read-only. Inside the JSON, use the trust path as seen by the server process.

```json
{
  "trustFile": "/etc/clinicle/licensing/customer-trust.json",
  "warningDays": 30,
  "clockToleranceSeconds": 120,
  "requiredFeatures": ["agent.run"]
}
```

4. Restart the server after initial provisioning and after changing policy or public trust. A correctly configured instance logs no public signing material. A provisioning error keeps the application and recovery functions available while configured licensed operations fail closed. If the configuration itself is unreadable, agent execution fails closed until an operator repairs it. Treat `warningDays` and signed grace periods as acceptance-test settings until commercial decisions are made. Omit `requiredFeatures` for a test that only exercises activation and status.

A configuration written for an earlier build of this feature may contain `grants`: remove it, or the whole file is refused and agents stay off.

An optional `expectedCustomer` UUID establishes the customer binding before the first import. Without it, the first accepted license establishes the binding for the installation. `clockToleranceSeconds` accepts 0–900. `warningDays` accepts 0–365. The current entitlement boundary is `agent.run`, covering new direct and room-member agent turns and their server-dispatched entry points, including scheduled and webhook starts, messages sent into a running turn, Knowledge Base questions, data questions, the model-based steps of the semantic layer and live voice calls. Setup tests of providers, reading messages aloud, dictation and background upkeep (memory, cache warming) are not restricted. Enforcement is only as strong as the operator files: keep the configuration and trust file owned by an account the service cannot write as. A person who controls the server can switch licensing off. The composer keeps drafts and blocks sending while agent turns are restricted. Its status refreshes after import and on the server monitor. In-progress work is allowed to settle. User and bot authorization are still evaluated by the existing product controls. Expiration leaves settings, sign-in, license recovery, history and workspace exports available. Custom usage limits and maximum users are displayed as signed terms. They require a separately defined quota policy to enforce.

## Generating licences (vendor)

`devops/licensing/vendor-license.mjs` runs on the vendor's own computer, with Node 24 and this repository's packages installed. It never connects to the customer's server.

Once, make the signing key:

```sh
node devops/licensing/vendor-license.mjs keygen --vault <private folder>
```

Give customer servers `customer-trust.json` from that folder, and nothing else from it. Back the folder up: losing it means installing a new trust file on every server. The tool refuses a folder inside this repository. Use a long passphrase and keep the folder offline: the passphrase is the key file's only protection.

For each licence or renewal, with the activation request the customer sent (or the installation ID shown on their licensing page):

```sh
node devops/licensing/vendor-license.mjs issue --vault <private folder> --installation <id> --organization "<name>" --expires 2027-12-31 --out clinic.license
```

The tool remembers each installation's customer and sequence in the folder, and prints the customer ID. Spell the organization the same way every time, and run one `issue` at a time. It does not publish revocations or rotate keys.

## Customer activation and renewal

1. Sign in as the clinic's owner and open **Settings → Subscription & licensing**, or as Clinicle support and open the **Licensing** tab.
2. Export the activation request. Send the small JSON file via the agreed offline channel. It contains the product, application version, installation UUID and UTC timestamp.
3. Save the signed `.license` file returned by the vendor. Drop it on the licensing upload control or browse for it. Review the verified terms, then confirm installation. The current license stays in place until a replacement is accepted.
4. Renew using the same installation UUID. The vendor should issue a higher sequence with an effective start at or before import time and an updated expiration. Successful import restores purchased features immediately. For a new signing key, also provide the revised public trust file to the server operator before import.
5. If a clock anomaly is reported, correct the UTC clock using the site's approved time source. After a genuine rollback, recover once the clock again reaches the stored high-water mark within the tolerance. If the clock was accidentally far ahead, retain the ledger and contact the vendor for controlled recovery or rehosting. Clearing the ledger creates a different installation and loses downgrade protection against saved copies.

An activation request is a routing artifact. The vendor verifies the requester and installation UUID through the organization's authenticated offline channel before registration. The request is not proof of possession of a particular computer.

## Installation backup, recovery and rehosting

- `<OMB_DATA_DIR>/licensing/state.db` is separate from the portable workspace backup. Back it up with SQLite's backup API or after stopping the service and taking a consistent copy of the licensing directory. Keep the newest copy under access control. Keep the current trusted public file and operator configuration backed up separately.
- For a move of the same installation, stop the original, restore its current ledger and operator configuration onto the replacement, and remove or isolate the retired host. VM migration and hardware upgrades retain licensing as long as one copy of the identity is active.
- For a new identity or suspected clone, export a request from the new host and have the vendor rehost, issue a new license, and publish a newer trust revision revoking the old installation's issued licenses. An offline retired host only learns the revocations when its operator installs the updated trust file.
- Maintain recovery records after each issuance and trust update. If a backup predates an import or a trust change, reinstate the newest known licensing state and trust revision before serving work. Full rollback of disk snapshots and binaries under privileged host access can erase local anti-rollback evidence. Offline licensing has no remote source of trustworthy time or device ownership.
- For a compromised signing key, install a newer public trust revision removing and revoking it. The vendor should issue a replacement under a new trusted key. A customer's sequence must be greater than its latest accepted license.

## API

All routes pass through the product's existing authentication gate, then the licensing role check. Browser mutations require proof of same origin. No route takes a filesystem path or multipart filename.

| Method and path | Permission | Request and result |
| --- | --- | --- |
| `GET /api/licensing/access` | Authenticated session | Reports the caller's four licensing capabilities for navigation and controls. |
| `GET /api/licensing` | owner or support | Status, verified terms when available, installation UUID, activation date, entitlement flags and UTC grace expiry. |
| `POST /api/licensing/request` | owner or support | Empty JSON request. Returns the versioned activation request for download. |
| `POST /api/licensing/preview` | owner or support | JSON `{"artifact":"<compact license>"}`; returns verified terms. |
| `POST /api/licensing/import` | owner or support | Same body as preview. Validates again and commits atomically. |
| `GET /api/licensing/history?before=N` | owner or support | Up to 50 accepted imports, with the next cursor when a page is full. |
| `GET /api/licensing/audit?before=N` | owner or support | Up to 50 status, trust, request and verification events. |

API refusals return an HTTP status, short `code` and safe `error`. Typical codes are `signature`, `untrusted_key`, `product`, `customer`, `installation`, `compatibility`, `expired`, `future`, `version`, `superseded`, `clock` and `rate_limit`. A refused preview or import does not overwrite the current artifact. An upload is capped at 32 KiB, with an additional allowance for JSON framing. Write requests are throttled per authenticated account.

## Release gates

1. Who manages the licence is fixed in `be/ai/server/licensing/host.ts`: the clinic owner and Clinicle support. A change there needs the negative tests in `licensing.e2e.test.ts` updated with it.
2. Re-run the vendor-tool-to-package workflow on all supported release targets, including a target with Python forwarding.
3. Approve the commercial entitlements, warning/grace values, quota semantics, shared-service execution policy, customer rehosting commitments and a protected public trust distribution ceremony.
4. Complete security, cryptographic compliance, filesystem, backup and incident recovery reviews. Provision production keys on a dedicated signing host or approved HSM-backed implementation. Keep application code-signing certificates separate from subscription signing keys.
5. Inspect the exact release binaries, customer archives and container contents. Verify signing source and private material are excluded before publishing. Keep the signing vault and its encrypted backups in a separate private place.

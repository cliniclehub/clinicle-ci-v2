# Clinicle Intelligence offline licensing

## Repository assessment and implementation plan

The README release title is Clinicle Intelligence V2. The product name in the application brand implementation is Clinicle Intelligence, with configurable customer branding. The development baseline is the locally available `pr49/main` at `3b348eeb`. The private remote and its open PRs could not be inspected with the available GitHub authentication. Local Slice 8 characterization and migration records show that product authorization is still changing.

React/Vite settings use the existing viewer, navigation, locale catalogs and settings primitives. Node 24 is the HTTP, session, authorization and agent runtime boundary. The Python/FastAPI sidecar receives signed request principals over a Unix socket as route groups move. Python is optional and absent from some customer packages, so licensing lives in the Node host. No Python routes or existing auth stores move. Password account identities are read through the existing live people store. SQL migrations use SQLite locally, mirroring the existing Node product stores.

The distributable server is assembled by the esbuild server bundler, the npm packaging script and the Docker runtime stages. This snapshot has no Electron shell. The private Studio is a separate Node 24 application with its own local browser interface, SQLite database, build input and output. Its source is kept outside this repository. Existing tests use Vitest, happy-dom, and packaged server smokes. Licensing tests run independently of Python and AI.

Implementation order:

1. Define the shared wire format, verification-only customer module and versioned SQLite ledger. Protect imports, time, and entitlement reads with transactions.
2. Add a permission adapter, authenticated API and an optional Settings page. Check configured entitlements at direct and room agent execution.
3. Build the private operator studio. Register activation requests, persist business records, sign and export licenses, and export public trust material offline.
4. Exercise activation, expiry, renewal and authorization with temporary keys. Verify customer build inputs and outputs, then document operation and release gates.

## Trust boundaries

Customer servers consume verification-only Ed25519 public keys. The installer provisions trust from an authenticated offline release or through its privileged configuration channel. A revision watermark protects against accidentally reverting a trust update. The license carries a key ID and the signature covers that ID, the format and all operational claims. License files cannot add trust. Revocation uses the same authenticated trust distribution channel. Existing legacy enterprise license keys have a separate format and purpose.

The customer ledger stores the persistent installation UUID, clock high-water mark, highest accepted sequence, customer binding, current signed artifact, and licensing audit. This state is deliberately outside the product workspace export/import protocol. Renewals replace the current artifact and add history in one transaction. An OS operator controls the config. The clinic owner and Clinicle support manage the licence from the app. The optional activation flag defaults off.

The vendor tool (`devops/licensing/vendor-license.mjs`) runs on the vendor's computer. A separate Studio, where used, only listens on loopback, uses a short-lived operator session, independent key passphrases, transactional issuance and encrypted private keys. Operator records and keys remain in vendor storage. A copied activation request discloses only installation identity, product, version and timestamp.

## Threat model

| Threat | Controls and residual risk |
| --- | --- |
| Forgery, algorithm confusion, file alteration | Fixed Ed25519 and signing domain, pinned public keys and fingerprints, canonical bytes, bounded strict schemas. Security depends on protection of the signing key and trust channel. |
| Replay, downgrade and concurrent renewals | Installation/customer binding, monotonic sequence and trust revision, transactional writes, full runtime verification. Rolling back every copy of local state defeats an offline watermark. |
| Clock manipulation | UTC, monotonic high-water mark, bounded skew and restricted state. Clock, VM and storage can all be manipulated by a privileged host operator. |
| Installation cloning | Random persistent UUID avoids fragile hardware identifiers. Complete copies can share identity. Recover deliberately, or rehost and distribute revocation. |
| Import abuse and privilege escalation | Existing account authentication, a role check (owner or Clinicle support), authenticated mutating origin, bounded JSON/file sizes and request concurrency. Vendor uses an independent local operator session. |
| Malicious files, traversal and exhaustion | No supplied filename is used for writes. Size and field limits precede crypto; audit/history are bounded per response. Operator should monitor disk capacity. |
| Key theft and unauthorized generation | Separate source and deployment, dedicated operator OS account, encrypted PKCS#8, passphrase required for signing, audit, authenticated public trust rotation. Privileged vendor compromise still requires key revocation and reissue. |
| Executable or DB modification | Protect the service user, OS and filesystem. Check packaged artifact separation. Signed artifacts provide no enforcement guarantee after binaries are modified. |
| Dependency/CI secret leakage | Node standard crypto and existing pinned schema dependency; production keys are never build inputs. Customer build checks inspect produced artifacts. Existing package dependency and code-signing policies still apply. |
| Availability and data retention | Enforcement blocks configured licensed actions; essential administration, recovery and data export stay reachable. No deletion, encryption or remote calls are triggered by license state. |

The implementation and operating procedures require security review before a commercial deployment.

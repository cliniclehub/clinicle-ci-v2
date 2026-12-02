# Offline licensing implementation report

This records the first implementation. Since then the licence is managed by role (clinic owner and Clinicle support) instead of named grants, every route that runs a model is checked, and `devops/licensing/vendor-license.mjs` signs licences. [Operating instructions](operations.md) describe the current behaviour.

The customer branch is based on the locally available `pr49/main` at `3b348eeb`. Application branding uses **Clinicle Intelligence**. The main README uses **Clinicle Intelligence V2** for this release. The GitHub connection could not read the private repository or current open PRs, so the available local migration and auth history supplied the integration baseline.

## Delivered

- Customer verification, policy, permissions, versioned SQLite ledger and security tests are in `be/ai/server/licensing/`. The Node server validates at boot, before agent dispatch, during status checks and on a timed monitor. Renewal, revocation and lifecycle state do not depend on the Python sidecar or a licensing service.
- The Subscription & licensing page uses the product's Settings components. Its controls use scoped server grants. It includes offline activation export, verified drag-and-drop previews, renewal confirmation, entitlement details and paginated history and audit. The composer reflects agent-run restrictions and retains drafts. English and Arabic strings are provided, with the repository's normal fallback for other locales.
- The private Studio has its own source and build. Its loopback GUI maintains organizations, contacts, installations and rehosting, contract terms, manual payment records, previews, signing, re-downloads, encrypted key storage, public trust exports and operator audit. It runs on Node 24 without customer source or extra packages after building.
- The server bundle, npm assembly and CI UI build check for vendor signing material. Docker build inputs and Git-generated customer source archives exclude the legacy issuer and signing fixtures. The legacy enterprise verifier's behavior is preserved.
- The [architecture and threat model](architecture.md), [wire protocol](protocol.md) and [operating and release instructions](operations.md) document the deployment choices. The independent Studio ships with a separate vendor runbook.

## Verification

| Check | Result |
| --- | --- |
| Targeted Vitest regression run | 212 tests passed across 9 files |
| Cross-application HTTP and lifecycle tests | 3 tests passed with external network denied and loopback available |
| Existing packaged server smoke | Passed, including execution outside the repository and the container launcher |
| TypeScript, Vite build, targeted lint and locale checks | Passed |
| Customer package separation | Server and UI scan passed. The offline npm tarball contains the verifier, with Studio code and signing fixtures excluded. |
| Browser preview | Viewed the Studio dashboard and issuance history. In the actual customer UI, selected a Studio-signed fixture file, previewed its claims, confirmed the import and observed active status, enabled agent access and a history entry. |

The lifecycle tests use real temporary Ed25519 keys and include forged and changed files, unsigned and malformed files, key and installation mismatch, expiration, grace, clock rollback, concurrent imports, replay, downgrade, key rotation, rehosting, offline revocation, rejected imports and renewal. The packaged test uses real password sign-in, named grants, scope checking and same-origin enforcement. The product test took the same agent enforcement path through the service, without model inference.

## Remaining production decisions

Final role grants, commercial defaults and quotas, production keys, independent security/compliance sign-off and release remain pending. The generic signed seat and usage limits are displayed and carried through renewal. Enforcement for those limits depends on approved units, periods and quota rules. The current configured enforcement point is new agent turns. Tests ran on the local Node 24/macOS environment. Docker packaging rules passed their regression tests, while a full Docker image build and Windows execution remain to be verified as part of release. Offline protections cannot guarantee resistance to a privileged host operator who can copy or roll back all storage or modify binaries. Restore with a current ledger and trust revision, and distribute revocations through the authenticated offline channel.

No production data, signing keys, deployment, push, merge, or publication was used for these checks.

# Intelligence sandbox & secrets hardening notes

Living notes for P7 hardening. Not a substitute for production security review.

## Browser / computer sandbox

- Deployment flag: `INTELLIGENCE_BROWSER_ENABLED` (default off). Agent tools also require the agent’s browser capability.
- SSRF: only `http`/`https`; no embedded credentials; private/loopback/link-local/metadata hosts blocked unless `INTELLIGENCE_BROWSER_ALLOW_PRIVATE` (local only).
- Domain allow-list comes from the Intelligence Settings desktop profile (`allowedDomains`).
- Action budget: profile `maxActions` (1–500, default 60). Exhausted sessions refuse further actions.
- Evidence: screenshots/text stored inline up to 2 MB; typed text is never persisted in step logs (length only).
- Artifact responses set `nosniff`, `sandbox` CSP, and `private, no-store`.
- Playwright runs on a dedicated worker thread; missing Chromium raises a clear unavailable error.

## Secrets

- Bot Builder SQL connectors and webhook tools store **vault references only** (`credentialRef` / `signingSecretRef`); APIs never return secret values.
- Intelligence Settings vault locators reject raw secret paste patterns; export strips secret values and org id.
- Builder audit `scrub()` redacts keys matching password/secret/token/credential/authorization/api_key.
- Companion pairing codes are hashed at rest; device tokens are bearer secrets shown once.

## Env vars (`be/config/.env.example`)

Documented (commented defaults):

- `INTELLIGENCE_MODEL_API_KEY` / `OPENAI_API_KEY`, `INTELLIGENCE_MODEL_BASE_URL`, `INTELLIGENCE_MODEL_NAME`
- `INTELLIGENCE_BROWSER_ENABLED` (default off)
- `INTELLIGENCE_BROWSER_ALLOW_PRIVATE` (local-only escape hatch)

## Operational checklist

1. Keep `INTELLIGENCE_BROWSER_ENABLED=false` in shared environments until profiles + allow-lists are set.
2. Never set `INTELLIGENCE_BROWSER_ALLOW_PRIVATE=true` outside a developer laptop.
3. Prefer vault secret refs over putting keys in agent configs or connector rows.
4. Apply migrations `003`–`011` before exercising engines / computer / approvals / rooms+channels (`011_rooms_channels.sql`).

## Local blocker (2026-12-03)

Docker Desktop daemon was down (`docker.sock` missing). `make start-db` hung waiting for Postgres; migrations through `011` were **not** applied. Re-run when Docker is up:

```bash
make start-db
make migrate-db TARGET=local
make migrate-db-status TARGET=local
```

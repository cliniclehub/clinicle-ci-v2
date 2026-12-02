# test_unit_be

Backend unit tests. Today they are colocated with the code as `*.test.ts` under `be/ai/**`
(mostly `be/ai/server/`, plus `be/ai/shared/`, `be/ai/companion/`, `be/ai/connector/`,
`be/ai/enterprise/` and `be/ai/evals/`). `pnpm test` runs them with Vitest using
`fe/desktop/vite.config.ts` from the repo root; `make test-unit-be` runs only `be/ai`.
The Composio broker has its own config (`pnpm broker:test`).

## Sign-in and visibility characterization

These pin what the TypeScript server does today, so a replacement (Slice 8, not started) can be checked against it. A
failure means behaviour changed. Some pinned answers are open questions, marked in the test, not promises.
The password lockout cases pin the fix in DECISIONS 112: parallel wrong passwords are counted as they start, and a
sign-in forgives only that account's own wrong ones. A local caller that writes `X-Forwarded-For` still gets a fresh
count; that one is still an open question.

| Suite | What it pins |
|---|---|
| [`auth-matrix.e2e.test.ts`](../be/ai/server/auth-matrix.e2e.test.ts) | A shared clinic server over HTTP: credential x endpoint answers, role x bot visibility and department walls (hidden as 404), private conversations, session term and slide, cookie name and flags, cross-site rules, stream tickets, password and pairing lockouts. Also runs against another server by base URL: see [`testing/auth-matrix.ts`](../be/ai/server/testing/auth-matrix.ts) |
| [`auth-modes.e2e.test.ts`](../be/ai/server/auth-modes.e2e.test.ts) | Local trust on one person's server and in the desktop app: Host, Origin, browser and proxy headers, the owner and companion capabilities, paired devices |
| [`password-parity.test.ts`](../be/ai/server/password-parity.test.ts) | Stored scrypt hashes ([vectors](../be/ai/server/testing/fixtures/password-hash-vectors.json)), NFC, accepted hash parameters, UTF-16 length limits, how many checks run or wait |

Not covered by these three: email-code and Google or Microsoft sign-in, Cloud home, Team Cloud and hosted workspaces,
the relay and tunnel listeners, WebSocket upgrades, event stream frames, and sessions after an unclean restart.

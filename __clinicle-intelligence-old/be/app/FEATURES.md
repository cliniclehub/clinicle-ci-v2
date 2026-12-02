# Adding a feature in Python

A feature is a route group, `feature-<name>`, under `/api/features/<name>`. The Node server signs people in and
forwards the request; this app answers it and keeps the feature's own database. Every feature is **off until named**.
The starter, `feature-notes` ([`src/clinicle_app/features/notes/`](src/clinicle_app/features/notes/__init__.py)), is
the example to copy. This covers the server only: a screen in the web app is separate work.

Tried on macOS, and first on Linux (2026-11-28, Docker, arm64): the server image built, its notes check passed, and
part of the Python tests ran, with 6 failures ([what ran and what is open](../../docs/migration/BLOCKERS.md#first-linux-run-2026-11-28)). A
[second run](../../docs/migration/BLOCKERS.md#second-linux-run-2026-11-28) passed those 6 and found two other test
problems.
amd64, CI, Team Cloud and Windows are **untested**.

## Add one

`<name>` starts with a letter and holds a-z, 0-9 and `-`, 40 characters at most (say `shift-list`). The Python folder
uses `_` for `-` (`shift_list`).

1. **Python.** Copy `src/clinicle_app/features/notes/__init__.py` to `features/shift_list/__init__.py`. Keep
   `routes(data_dir) -> list[Route]` and its shape; change the paths, the SQL, `MIGRATIONS`, the messages and every
   `"notes"` database name to `"shift-list"`.
2. **Register it** in `src/clinicle_app/features/__init__.py`: import the module and add
   `"feature-shift-list": shift_list.routes` to `FEATURES`.
3. **Forward it:** in `be/ai/server/python-app/groups.ts`, add one line to `PYTHON_ROUTE_GROUPS` after the notes line:
   `featureGroup("shift-list", "/api/features/shift-list"),`
4. **Only if staff may use it:** add one line to `CLIENT_ALLOW` in `be/ai/server/request-auth.ts`, listing only the
   methods and paths your routes answer. Without it, only the owner and admins reach the feature.
   `{ methods: ["GET", "POST", "DELETE"], path: /^\/api\/features\/shift-list(?:\/[\w-]{1,64})?$/, feature: "pythonApp" },`
5. **Update two exact lists** in `be/ai/server/python-app/principal.test.ts`: append `"feature-shift-list"` to the
   group names and to the `noStore` names.
6. **Test it.** Copy `tests/unit/test_feature_notes.py` to `test_feature_shift_list.py` and change it to your routes.
   Add your staff line's cases to `be/ai/server/request-auth.test.ts` (copy the "a Python feature's routes" block).
   Before real use, also copy `tests/contract/test_feature_notes_contract.py`: it runs the real server and app.
7. **Run**, from the repository root (Node 24, `pnpm install` done):

```bash
(cd be/app && uv sync --locked --all-extras && uv run ruff format . && uv run ruff check . && uv run pyright)
(cd be/app && .venv/bin/python -m pytest -q tests/unit/test_feature_*.py)
pnpm exec vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/python-app be/ai/server/request-auth.test.ts
pnpm typecheck && pnpm lint
```

No other file changes: not `index.ts`, the Dockerfile, the compose files or backup.

## Rules

**Storage**
- Open the database only with `open_feature_db(data_dir, "<name>", MIGRATIONS)` (`features/storage.py`). It is
  `<data folder>/features/<name>.db`. Keep nothing under `python-app/` (backup leaves it out), and no other file or
  folder under `features/`: a database in a subfolder is copied while live, and a `*.db` that is not SQLite fails
  every backup.
- `MIGRATIONS` only grows at its end; no `BEGIN` or `COMMIT` inside. A build older than the database answers 503.
- Write only while answering a request (no background threads), in one transaction: `BEGIN IMMEDIATE` inside
  `with db:`. After a delete commits, call `empty_wal(db, "<name>")`.
- Run SQL through `run_in_threadpool`. A blocked event loop can get the app restarted.

**People**
- Key every row, and every statement, on `principal.context["person"]`; with no person answer 403. Never key on a bot.
- A person with an email keeps one key across devices. A session without one is keyed on the session: re-paired, it
  no longer sees its rows. The machine's owner with no sign-in is `"owner"`, a different key from the owner's signed-in
  session. A local program on a shared server is nobody.

**Requests and replies**
- JSON only: bodies up to 1,000,000 bytes, no uploads; a GET carries no body; HEAD and the `Accept` header are not
  passed on.
- Reply with JSON, 32 MiB at most. A redirect, 204 or HTML becomes 502 (match item paths as `{id:path}`).
  Errors use `error_response` (`core/errors.py`).
- Answer within 10 s. Node then answers 504, although the write may still happen.
- For staff, do not name reply fields `bot`, `bots`, `group` or `groups`: the server rewrites those for members.

**Safety**
- Node refuses (400) a request holding a saved password or key, also one split between path, query and body or across
  query parameters. Your route's own `/api/features/<name>` is not counted as a part of one. It is best effort: three or
  more parts out of that order are missed, as is a half the caller percent-encodes only in part. A feature takes no
  secrets and makes no AI model calls.
- While a value is saved, Node also refuses (same 400) a request it cannot check for a value cut in two at a bounded
  cost: a long path or query (the more values saved, the shorter: with about 200 saved passwords that hold punctuation,
  a query of about 3,000 characters), a path of thousands of segments, or a large body beside a path or query that
  matches the start or end of many saved values. Keep paths and query strings short and put long input in the body.
- Node also masks a saved password or key in the app's reply, one text, key or number at a time: a note saved before its
  text became one is answered masked (502 if it cannot be masked). One split across fields of a reply is missed.
- Masking changes only the answer. The saved text stays in the feature's database and its backups, and no purge covers
  `features/*.db`. Saving a masked text back replaces the stored one with it.
- Log no stored or sent text: the error's type only.
- **Synthetic data only** until the owner has reviewed the feature for patient data.
- Feature data is **not hidden from bots**: on the server image a bot's shell runs as the same user and can read
  `features/*.db`, as it can the messages; where a local call counts as the owner it can also call the routes.

## Turn it on

- **Checkout:** `cd be/app && uv sync`, then from the root
  `OMB_PYTHON_APP=1 OMB_PYTHON_ROUTES=feature-notes pnpm dev:server`.
- **Server image** built with the feature: in `.env` set `OMB_PYTHON_APP=1` and
  `OMB_PYTHON_ROUTES=feature-notes,feature-shift-list`, then `docker compose up -d`. On a server the installer made,
  `compose.yaml` must list `OMB_PYTHON_APP:` and `OMB_PYTHON_ROUTES:`; if not, run the installer again (an ordinary
  update does not add them).
- **Check:** as owner or admin, `GET /api/python/health`, then your route. A misspelt name is logged
  (`names no route group`).
- App down: 503. Not named: an unknown route (404; 403 for staff). Once **any** feature is on, staff get 404 instead
  of 403 on the other features' staff paths.
- Stays off on Windows, Team Cloud and hosted workspaces. The cloud-home and Podman images ship no Python; the desktop
  app and npm package do not ship this app.

**Roll back:** take the name out (or remove `OMB_PYTHON_APP`) and restart (`docker compose up -d`). The database stays
in `features/` until you delete it by hand.

## Backup, restore, move

- **Backup** takes an online snapshot of every `features/*.db`, with no code per feature. Each is consistent in itself,
  not with the same instant as the messages. A database it cannot read, or a linked one, fails the whole backup and is
  named. A backup made before a delete still holds the text.
- **Restore** replaces `features/` whole at the next start, before the app starts. Restoring a backup that has no
  `features/` leaves today's feature data only in the safety copy (`.backups/safety-<id>`).
- **Move** a whole server by backup and restore, or by copying the stopped data volume. Send to My Cloud carries bot
  folders only. A copy frozen by a move refuses feature writes; "forget" deletes its `features/`.
- A disabled person's feature data is **kept**. Team Cloud's removal of team-private data does not cover feature
  databases (features are off there).

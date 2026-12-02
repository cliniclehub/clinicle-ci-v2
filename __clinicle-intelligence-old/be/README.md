# be

Backend code.

- `be/ai/`: the Node agent server and the services that used to sit at the repo root:
  `server/` (harness server and HTTP + SSE API), `shared/` (wire types shared with the app),
  `companion/`, `connector/`, `relay/`, `cloudflare/` (Workers), `enterprise/`, `evals/`,
  `skills/` and `announcements/`. Its TypeScript configs are `be/ai/tsconfig.server.json`,
  `be/ai/tsconfig.server.build.json` and `be/ai/tsconfig.companion.build.json`.
- `be/app/`: the Python FastAPI app that takes over the Node server's routes one slice at a time, behind it on a
  Unix socket. It runs only with `OMB_PYTHON_APP=1`. See [`be/app/README.md`](app/README.md) and the plan in
  [`devops/docs/system_docs/python-backend-migration-analysis.md`](../devops/docs/system_docs/python-backend-migration-analysis.md).

Design notes and verification guides for the agent app live in
[`devops/docs/agent-app`](../devops/docs/agent-app/).

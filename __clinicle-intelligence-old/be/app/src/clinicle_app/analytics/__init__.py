"""The agent platform's analytics engine (be/ai/server/agent-platform/analytics), ported for Slice 5 step b of
devops/docs/system_docs/python-backend-migration-analysis.md: the planner (`planWithSimilarity`, `planQuestion`), the
compiler (`compilePlan`) and the answer's wording (`render`), replayed in shadow against the Node server's own model
replies and catalog search results (shadow.py `compare_analytics`). Nothing here is served, and nothing asks a model,
an embedding model, Milvus or SQL Server: every call is answered from what the Node server recorded.

Values are what `core.jscompat.js_json_loads` returns, in JavaScript's shapes: catalogs, plans and outcomes are dicts
whose key order is Node's, so `js_json_dumps` of an outcome is Node's `JSON.stringify` of its own. JavaScript's
`undefined` is `UNDEFINED`; a function a lookup found on Object.prototype (`COUNT_WORDS["constructor"]`) is a
`JsFunction`, which JSON leaves out as Node's does.
"""

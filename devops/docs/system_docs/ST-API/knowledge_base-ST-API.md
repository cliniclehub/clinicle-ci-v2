# knowledge_base — API System Test Plan

Status: draft (inventory; pytest modules not yet authored)  
Last updated: 2026-12-02

**Location (planned):** `test_st_api/tests/knowledge_base/`  
**Runner:** pytest against a running backend (`test_st_api`)  
**UI journeys:** [`10-intelligence-workspace-ST-UI.md`](../ST-UI/10-intelligence-workspace-ST-UI.md)  
**Unit coverage (exists):** `test_unit_be/tests/v1/knowledge_base/`

## Purpose and ownership

QA-owned HTTP/API system tests for the `knowledge_base` backend surface. Suites
should prove contracts, authorization (`org.knowledge_base.*`), tenant isolation,
document limits, lexical/hybrid search, and semantic search when
`INTELLIGENCE_VECTORS=1` (Milvus + embeddings); otherwise semantic→hybrid fallback.

## Requirement coverage

| Module BRD IDs | Focus | Specs |
|---|---|---|
| INT-03–INT-05 | CRUD, search, org isolation | planned below |

## Spec inventory (planned)

- `test_crud.py` — knowledge base and document create/list/get/delete
- `test_search.py` — lexical/hybrid search hits and empty query rejection
- `test_semantic_search.py` — semantic mode with vectors enabled (org/kb filter) and hybrid fallback when flag off
- `test_auth_and_isolation.py` — permission gates and cross-org 404

## Known gaps

- No `test_st_api` modules yet; unit tests cover service behavior with mocked DB.
- Keep this inventory current when adding/removing pytest modules.

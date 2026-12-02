"""semantic/retrieval.ts, its keyword path: a search index over the organization's semantic knowledge. It finds
candidates; it decides nothing. Every hit is re-read from the registry at search time and marked authoritative only if
the record it points at is approved and current; a hit whose record is gone is dropped and its index row turned off.
Matching is exact phrases first, then weighted keywords.

Not ported (Slice 5 step i): embeddings, Milvus and the vector queue's passes. This is the index as the TypeScript
behaves with no embedding model: it queues no job, a sync pass does nothing and says vectors are off, a repair finds
nothing and a reindex is refused. A running server that has an embedding model needs step i first.
"""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import Callable
from typing import Final, cast

from ...analytics.resolver import content_stems, locate, stems
from ...core.jscompat import (
    js_json_dumps,
    js_json_loads,
    js_len,
    js_round,
    js_slice,
    js_trim,
    js_truthy,
    js_utf8,
    utf16_key,
)
from ...core.jsmath import js_math_log
from ...core.jsregex import js_regex
from ..values import Json, nullish, prop, same
from .registry import SemanticRegistry
from .store import Audit, PlatformError, PlatformStore, Row, now_ms, principal_label

_DOCUMENT_CHUNK: Final = 800
_JOB_RETENTION_MS: Final = 7 * 86_400_000
_LIVE: Final = "('pending', 'processing', 'retryable')"
# Why an entry has no vector while it holds a held value (the vector pass writes it): not a problem to report.
_HELD_ENTRY: Final = (
    "The entry holds a value the server keeps secret, so it is found by its words only and has no vector."
)
_OPEN: Final = ("open", "answered", "pending_approval", "conflict")
_PARAGRAPHS: Final = js_regex(r"\n\s*\n", "u")
_SPACES: Final = js_regex(r"\s+", "gu")


def _hex(text: str) -> str:
    return hashlib.sha256(js_utf8(text)).hexdigest()


def _loads(text: str) -> Json:
    return js_json_loads(text)


def _embed_text(title: str, body: str) -> str:
    return js_slice(f"{title}. {body}", 0, 1000)


def pattern_key_of(question: str) -> str:
    """The content words of a question in a fixed order."""
    return " ".join(sorted(dict.fromkeys(content_stems(question)), key=utf16_key))


def _example_view(row: Row) -> Json:
    return {
        "id": row["id"], "pattern": row["pattern"], "question": row["question"],
        "metricDefinitionId": row["metric_definition_id"], "mappingSetId": row["mapping_set_id"],
        "metricId": row["metric_id"], "plan": _loads(row["plan_json"]), "clarificationId": row["clarification_id"],
        "queryId": row["query_id"], "status": row["status"],
        "feedback": {"correct": row["correct"], "incorrect": row["incorrect"]}, "createdBy": row["created_by"],
        "createdAt": row["created_at"],
    }  # fmt: skip


class KnowledgeIndex:
    """`createKnowledgeIndex`. `clarifications` answers the clarifications (they are made after the index: the two
    refer to each other); `metric_live` says whether a catalog still carries a metric in an approved version."""

    def __init__(
        self,
        platform: PlatformStore,
        audit: Audit,
        registry: SemanticRegistry,
        clarifications: Callable[[], object],
        metric_live: Callable[[str, str], bool],
        held: Callable[[str], str],
        now: Callable[[], int] = now_ms,
        new_uuid: Callable[[], object] = uuid.uuid4,
        vector_store: str | None = None,
    ) -> None:
        """`vector_store`: the name of the vector database configured beside the index, which only its status says."""
        self._platform, self._audit, self._registry = platform, audit, registry
        self._clarifications, self._metric_live, self._held = clarifications, metric_live, held
        self._vector_store = vector_store
        self._now, self._uuid, self._ws = now, new_uuid, platform.workspace_id

    def _row_of(self, doc_id: str) -> Row | None:
        return self._platform.get(
            "SELECT * FROM semantic_index WHERE workspace_id = ? AND doc_id = ?", self._ws, doc_id
        )

    def _put(self, doc_id: str, kind: str, ref: Json, title: str, body: str, phrases: list[str]) -> None:
        kept = list(dict.fromkeys(phrase for phrase in map(js_trim, phrases) if phrase))[:40]
        said = [word for phrase in [*kept, title] for word in content_stems(phrase)]
        tokens = " ".join([*dict.fromkeys(said), *content_stems(body)])
        shown_title, shown_body = js_slice(title, 0, 200), js_slice(body, 0, 2000)
        with self._platform.transaction():
            self._platform.run(
                "INSERT INTO semantic_index (doc_id, workspace_id, kind, ref_json, title, body, phrases_json, tokens, "
                "active, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) "
                "ON CONFLICT(workspace_id, doc_id) DO UPDATE SET kind = excluded.kind, ref_json = excluded.ref_json, "
                "title = excluded.title, body = excluded.body, phrases_json = excluded.phrases_json, "
                "tokens = excluded.tokens, active = 1, updated_at = excluded.updated_at, "
                "content_hash = excluded.content_hash, embedding = CASE WHEN semantic_index.content_hash = "
                "excluded.content_hash THEN semantic_index.embedding ELSE NULL END",
                doc_id, self._ws, kind, js_json_dumps(ref), shown_title, shown_body, js_json_dumps(kept), tokens,
                self._now(), _hex(_embed_text(shown_title, shown_body)),
            )  # fmt: skip

    def _drop(self, doc_id: str) -> None:
        self._platform.run(
            "UPDATE semantic_index SET active = 0, updated_at = ? WHERE workspace_id = ? AND doc_id = ? "
            "AND active = 1", self._now(), self._ws, doc_id,
        )  # fmt: skip

    def _sync_definition(self, definition_id: str) -> None:
        """One definition's entry, from the version in force. One with no approved version is not indexed."""
        approved = self._registry.approved(definition_id)
        latest = self._registry.get(definition_id)
        doc_id = f"def:{definition_id}"
        if not approved:
            # Known to have no source: still findable, so a question about it is explained.
            if latest and latest["kind"] == "mapping" and latest["status"] == "blocked":
                body = latest["body"]
                self._put(doc_id, "concept", {"definitionId": definition_id, "version": latest["version"]},
                          body["conceptKey"].replace("_", " "), nullish(prop(body, "missing"), ""), [])  # fmt: skip
            else:
                self._drop(doc_id)
            return
        body, kind = approved["body"], approved["kind"]
        ref: dict[str, Json] = {"definitionId": definition_id, "version": approved["version"]}
        if kind == "concept":
            self._put(doc_id, "concept", ref, body["name"], body["description"],
                      [body["name"], body["key"].replace("_", " "), *body["synonyms"]])  # fmt: skip
        elif kind == "metric":
            metric = body["metric"]
            if approved["mappingSetId"]:
                ref["mappingSetId"] = approved["mappingSetId"]
            ref["metricId"] = metric["id"]
            self._put(doc_id, "metric", ref, metric["name"], metric["description"],
                      [metric["name"], metric["id"].replace("_", " "),
                       *nullish(prop(metric, "synonyms"), [])])  # fmt: skip
        elif kind == "mapping" and js_truthy(prop(body, "value")):
            value = body["value"]
            where = f"{body['object']}.{body['column']} = {value['stored']}"
            self._put(doc_id, "value", ref, value["label"], where, [value["label"], *value["aliases"]])
        else:
            self._drop(doc_id)

    def _example_row(self, example_id: str) -> Row | None:
        return self._platform.get(
            "SELECT * FROM semantic_examples WHERE workspace_id = ? AND id = ?", self._ws, example_id
        )

    def _sync_example(self, example_id: str) -> None:
        row = self._example_row(example_id)
        if row is not None and row["status"] == "verified":
            ref = {"exampleId": example_id, "mappingSetId": row["mapping_set_id"], "metricId": row["metric_id"]}
            self._put(f"ex:{example_id}", "example", ref, row["question"], row["pattern"], [row["question"]])
        else:
            self._drop(f"ex:{example_id}")

    def _standing(self, kind: str, ref: Json) -> bool | None:
        """Whether the record a hit points at is approved and current, read now. None: it no longer exists."""
        if kind == "document":
            return False
        if kind == "clarification":
            request_id = prop(ref, "clarificationId")
            request = self._clarifications().get(request_id) if js_truthy(request_id) else None  # type: ignore[attr-defined]
            return False if request and request["status"] in _OPEN else None
        if kind == "example":
            example_id = prop(ref, "exampleId")
            row = self._example_row(example_id) if js_truthy(example_id) else None
            if row is None:
                return None
            return row["status"] == "verified" and self._metric_live(row["mapping_set_id"], row["metric_id"])
        definition_id = prop(ref, "definitionId")
        approved = self._registry.approved(definition_id) if js_truthy(definition_id) else None
        if approved:
            if not same(approved["version"], prop(ref, "version")):
                return False
            mapping_set = prop(ref, "mappingSetId")
            if approved["kind"] != "metric" or not js_truthy(mapping_set):
                return True
            return self._metric_live(mapping_set, nullish(prop(ref, "metricId"), ""))
        latest = self._registry.get(definition_id) if js_truthy(definition_id) else None
        return False if latest and latest["status"] == "blocked" else None

    def definition_changed(self, definition: Json, event: str) -> None:
        """Follows the registry."""
        self._sync_definition(definition["id"])

    def clarification_changed(self, request: Json) -> None:
        """Open questions are findable too, so a word already asked about is recognised. Never authoritative."""
        doc_id = f"clr:{request['id']}"
        if request["status"] in _OPEN:
            self._put(doc_id, "clarification", {"clarificationId": request["id"]}, request["subject"],
                      request["question"], [request["subject"]])  # fmt: skip
        else:
            self._drop(doc_id)

    def rebuild(self) -> int:
        """Rebuilds every entry from the registry and the example library."""
        # Document passages are not rebuilt from the registry: those written without a hash of their text get one.
        for row in self._platform.all(
            "SELECT * FROM semantic_index WHERE workspace_id = ? AND content_hash IS NULL", self._ws
        ):
            self._platform.run(
                "UPDATE semantic_index SET content_hash = ? WHERE workspace_id = ? AND doc_id = ?",
                _hex(_embed_text(row["title"], row["body"])), self._ws, row["doc_id"],
            )  # fmt: skip
        self._platform.run(
            "UPDATE semantic_index SET active = 0 WHERE workspace_id = ? AND kind != 'document'", self._ws
        )
        ids = self._platform.all("SELECT DISTINCT id FROM semantic_definitions WHERE workspace_id = ?", self._ws)
        for row in ids:
            self._sync_definition(row["id"])
        for row in self._platform.all("SELECT id FROM semantic_examples WHERE workspace_id = ?", self._ws):
            self._sync_example(row["id"])
        for request in self._clarifications().list({"status": list(_OPEN)}):  # type: ignore[attr-defined]
            self.clarification_changed(request)
        return len(ids)

    def _waiting(self) -> int:
        row = self._platform.get(
            f"SELECT COUNT(*) AS n FROM semantic_index_jobs WHERE workspace_id = ? AND state IN {_LIVE}",  # noqa: S608
            self._ws,
        )
        return row["n"] if row else 0

    async def sync(self, options: Json = None) -> Json:
        """A pass over the vector queue: with no embedding model there is none to run."""
        return {"completed": 0, "superseded": 0, "retryable": 0, "failed": 0, "waiting": 0, "vectors": "off"}

    def status(self) -> Json:
        """Where the vector index stands: off, with whatever jobs an earlier configuration left."""
        states = {
            row["state"]: row["n"]
            for row in self._platform.all(
                "SELECT state, COUNT(*) AS n FROM semantic_index_jobs WHERE workspace_id = ? GROUP BY state", self._ws
            )
        }
        entries = self._platform.get(
            "SELECT COUNT(*) AS n, MAX(vector_synced_at) AS at FROM semantic_index "
            "WHERE workspace_id = ? AND active = 1 AND kind != 'clarification'", self._ws,
        )  # fmt: skip
        last = self._platform.get(
            "SELECT error FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ('retryable', 'failed') "
            "AND error IS NOT ? ORDER BY updated_at DESC LIMIT 1", self._ws, _HELD_ENTRY,
        )  # fmt: skip
        return {
            "store": self._vector_store, "vectors": "off", "model": None, "collection": None,
            "entries": entries["n"] if entries else 0, "synced": 0, "pending": states.get("pending", 0),
            "processing": states.get("processing", 0), "retryable": states.get("retryable", 0),
            "failed": states.get("failed", 0), "problem": nullish(last["error"] if last else None, None),
            "lastSyncedAt": entries["at"] if entries else None,
        }  # fmt: skip

    def jobs(self, limit: int = 100) -> list[Json]:
        rows = self._platform.all(
            "SELECT * FROM semantic_index_jobs WHERE workspace_id = ? AND state NOT IN ('completed', 'superseded') "
            "ORDER BY updated_at DESC LIMIT ?", self._ws, min(limit, 500),
        )  # fmt: skip
        return [{"id": row["id"], "docId": row["doc_id"], "op": row["op"], "state": row["state"],
                 "attempts": row["attempts"], "nextAt": row["next_at"], "error": row["error"],
                 "updatedAt": row["updated_at"]} for row in rows]  # fmt: skip

    def retry_failed(self) -> int:
        """Gives the jobs that were given up on another round of attempts."""
        return self._platform.run(
            "UPDATE semantic_index_jobs SET state = 'pending', attempts = 0, next_at = ?, updated_at = ? "
            "WHERE workspace_id = ? AND state = 'failed'", self._now(), self._now(), self._ws,
        )  # fmt: skip

    async def repair(self) -> Json:
        return {"orphans": 0, "missing": 0}

    async def reindex(self, actor: Json) -> Json:
        raise PlatformError(
            409,
            "Choose an embedding model first: without one the index matches words only and there are no vectors to "
            "rebuild.",
        )

    def forget_jobs(self) -> int:
        return self._platform.run(
            "DELETE FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ('completed', 'superseded') "
            "AND updated_at < ?", self._ws, self._now() - _JOB_RETENTION_MS,
        )  # fmt: skip

    async def search(self, query: str, options: Json = None) -> list[Json]:
        """Candidates for a question or a word, best first. `authoritative` is decided here, from the registry as it
        is now."""
        asked = stems(query)
        content = content_stems(query)
        kinds: list[str] = nullish(prop(options, "kinds"), [])
        clause = f" AND kind IN ({', '.join('?' for _ in kinds)})" if kinds else ""
        rows = self._platform.all(
            f"SELECT * FROM semantic_index WHERE workspace_id = ? AND active = 1{clause} LIMIT 5000",  # noqa: S608
            self._ws, *kinds,
        )  # fmt: skip
        frequency: dict[str, int] = {}
        for row in rows:
            for token in dict.fromkeys(row["tokens"].split(" ")):
                frequency[token] = frequency.get(token, 0) + 1

        def weight(token: str) -> float:
            return js_math_log(1 + len(rows) / (1 + frequency.get(token, 0)))

        total = 0.0
        for token in content:
            total += weight(token)
        total = total or 1.0
        pattern = pattern_key_of(query)
        scored: list[tuple[float, str, Row]] = []
        for row in rows:
            exact = 0
            for phrase in _loads(row["phrases_json"]):
                words = stems(phrase)
                useful = sum(1 for token in words if content_stems(token))
                found = locate(asked, words) if useful else None
                if found and found.how == "exact":
                    exact = max(exact, 100 + 10 * useful)
            if row["kind"] == "example" and pattern and pattern_key_of(row["title"]) == pattern:
                exact = max(exact, 200)
            if exact:
                scored.append((exact, "exact", row))
                continue
            tokens = set(row["tokens"].split(" "))
            hit = [token for token in content if token in tokens]
            if hit:
                matched = 0.0
                for token in hit:
                    matched += weight(token)
                scored.append((60 * matched / total, "keyword", row))
        limit = nullish(prop(options, "limit"), 8)
        hits: list[Json] = []
        for score, how, row in sorted(scored, key=lambda entry: -entry[0]):
            ref = _loads(row["ref_json"])
            state = self._standing(row["kind"], ref)
            if state is None:
                self._drop(row["doc_id"])
                continue
            tenths = js_round(score * 10) / 10
            # A held value is masked before the cut to 400 (DECISIONS 108).
            hits.append({"kind": row["kind"], "ref": ref, "title": row["title"],
                         "text": js_slice(self._held(row["body"]), 0, 400), "score": tenths, "how": how,
                         "authoritative": state})  # fmt: skip
            if len(hits) >= limit:
                break
        return hits

    # The verified example library: questions people asked, tied to the approved metric and the plan's shape.

    def examples(self, wanted: Json = None) -> list[Json]:
        status = prop(wanted, "status")
        chosen = js_truthy(status)
        clause = " AND status = ?" if chosen else ""
        rows = self._platform.all(
            f"SELECT * FROM semantic_examples WHERE workspace_id = ?{clause} ORDER BY updated_at DESC LIMIT ?",  # noqa: S608
            self._ws, *([status] if chosen else []), min(nullish(prop(wanted, "limit"), 200), 500),
        )  # fmt: skip
        return [_example_view(row) for row in rows]

    def example_for(self, question: str, granted: list[Json]) -> Json:
        """The verified example whose content words are this question's, among the catalogs the person is granted."""
        key = pattern_key_of(question)
        if not key:
            return None
        rows = self._platform.all(
            "SELECT * FROM semantic_examples WHERE workspace_id = ? AND pattern_key = ? AND status = 'verified' "
            "ORDER BY correct DESC, updated_at DESC", self._ws, key,
        )  # fmt: skip
        usable = [
            row for row in rows
            if any(same(entry["mappingSetId"], row["mapping_set_id"]) and row["metric_id"] in entry["metricIds"]
                   for entry in granted)
        ]  # fmt: skip
        # Two verified examples that disagree settle nothing.
        if not usable or any(
            (row["metric_id"], row["mapping_set_id"]) != (usable[0]["metric_id"], usable[0]["mapping_set_id"])
            for row in usable
        ):
            return None
        return _example_view(usable[0])

    def record_example(self, given: Json, actor: Json) -> Json:
        """Records a question against the metric that answered it. The same pattern for the same metric is one
        example."""
        # Masked before its stems make the pattern, where a held value is no longer found.
        question = self._held(given["question"])
        key = pattern_key_of(question)
        if not key:
            return None
        label = actor if isinstance(actor, str) else principal_label(actor)
        plan, status = given["plan"], given["status"]
        shape = {
            "filters": [one["valueId"] if "valueId" in one else one["column"] for one in plan["filters"]],
            "groupBy": nullish(prop(plan, "groupBy"), None), "series": nullish(prop(plan, "series"), None),
            "time": plan["time"].get("preset", "range"),
        }  # fmt: skip
        existing = self._platform.get(
            "SELECT * FROM semantic_examples WHERE workspace_id = ? AND pattern_key = ? AND mapping_set_id = ? "
            "AND metric_id = ?", self._ws, key, plan["mappingSetId"], plan["metric"],
        )  # fmt: skip
        example_id = existing["id"] if existing else f"ex_{self._uuid()}"
        if existing:
            # An example is promoted, never demoted, by being seen again.
            if existing["status"] == "candidate" and status == "verified":
                self._platform.run(
                    "UPDATE semantic_examples SET status = 'verified', updated_at = ? "
                    "WHERE workspace_id = ? AND id = ?", self._now(), self._ws, example_id,
                )  # fmt: skip
        else:
            self._platform.run(
                "INSERT INTO semantic_examples (id, workspace_id, pattern, pattern_key, question, "
                "metric_definition_id, mapping_set_id, metric_id, plan_json, clarification_id, query_id, status, "
                "created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                example_id, self._ws, key, key, js_slice(question, 0, 300),
                nullish(prop(given, "definitionId"), None), plan["mappingSetId"], plan["metric"], js_json_dumps(shape),
                nullish(prop(given, "clarificationId"), None), nullish(prop(given, "queryId"), None), status, label,
                self._now(), self._now(),
            )  # fmt: skip
            self._audit.record({
                "actor": actor, "action": "semantic.example", "targetKind": "semantic_example",
                "targetId": example_id, "outcome": "allowed",
                "detail": {"status": status, "metric": plan["metric"], "patternHash": _hex(key)[:12]},
            })  # fmt: skip
        self._sync_example(example_id)
        return _example_view(cast(Row, self._example_row(example_id)))

    def review_example(self, example_id: str, verdict: str, actor: Json, authorized: bool) -> Json:
        """A verdict on an example. Only someone who may explain the data can verify or reject one; anyone's verdict
        is counted."""
        row = self._example_row(example_id)
        if row is None:
            raise PlatformError(404, "No such example.")
        status = row["status"] if not authorized else "verified" if verdict == "correct" else "rejected"
        counted = "correct = correct + 1" if verdict == "correct" else "incorrect = incorrect + 1"
        self._platform.run(
            f"UPDATE semantic_examples SET {counted}, status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",  # noqa: S608
            status, self._now(), self._ws, example_id,
        )  # fmt: skip
        self._audit.record({
            "actor": actor, "action": "semantic.example.review", "targetKind": "semantic_example",
            "targetId": example_id, "outcome": "allowed", "detail": {"verdict": verdict, "status": status},
        })  # fmt: skip
        self._sync_example(example_id)
        return _example_view(cast(Row, self._example_row(example_id)))

    def stale_examples(self, mapping_set_id: str, metric_id: str) -> int:
        """Examples of a metric that is no longer approved stop resolving questions."""
        changed = self._platform.run(
            "UPDATE semantic_examples SET status = 'stale', updated_at = ? WHERE workspace_id = ? "
            "AND mapping_set_id = ? AND metric_id = ? AND status IN ('verified', 'candidate')",
            self._now(), self._ws, mapping_set_id, metric_id,
        )  # fmt: skip
        for row in self._platform.all(
            "SELECT id FROM semantic_examples WHERE workspace_id = ? AND mapping_set_id = ? AND metric_id = ?",
            self._ws, mapping_set_id, metric_id,
        ):  # fmt: skip
            self._sync_example(row["id"])
        return changed

    def add_document(self, given: Json, actor: Json) -> Json:
        """Text from a business document, as evidence to show beside a question: findable, never authoritative."""
        document = _hex(f"{given['source']}|{given['version']}")[:20]
        for row in self._platform.all(
            "SELECT doc_id FROM semantic_index WHERE workspace_id = ? AND active = 1 AND doc_id LIKE ?",
            self._ws, f"doc:{document}:%",
        ):  # fmt: skip
            self._drop(row["doc_id"])
        chunks: list[str] = []
        current = ""
        # Masked before it is split into passages and its whitespace collapsed, after which a held value is not found.
        for part in _PARAGRAPHS.split(self._held(given["text"])):
            paragraph = js_trim(_SPACES.sub(" ", part))
            if not paragraph:
                continue
            if current and js_len(current) + js_len(paragraph) > _DOCUMENT_CHUNK:
                chunks.append(current)
                current = ""
            current = f"{current} {paragraph}" if current else paragraph
            while js_len(current) > _DOCUMENT_CHUNK:
                chunks.append(js_slice(current, 0, _DOCUMENT_CHUNK))
                current = js_slice(current, _DOCUMENT_CHUNK)
        if current:
            chunks.append(current)
        title = f"{js_slice(self._held(given['title']), 0, 120)} ({self._held(given['version'])})"
        for index, chunk in enumerate(chunks[:500]):
            self._put(f"doc:{document}:{index}", "document", {}, title, chunk, [])
        self._audit.record({
            "actor": actor, "action": "semantic.document", "targetKind": "semantic_document", "targetId": document,
            "outcome": "allowed",
            "detail": {"chunks": min(len(chunks), 500), "version": js_slice(self._held(given["version"]), 0, 40)},
        })  # fmt: skip
        return {"id": document, "chunks": min(len(chunks), 500)}

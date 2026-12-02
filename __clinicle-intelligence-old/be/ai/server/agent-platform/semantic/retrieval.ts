// A search index over the organization's semantic knowledge: glossary entries, approved metrics and their synonyms, what
// stored codes mean, verified question examples, open questions and documents. It finds candidates; it decides nothing.
// Every hit is re-read from the registry at search time and marked authoritative only if the record it points at is
// approved and current, and only an authoritative hit may shape a query. A hit whose record is gone is dropped and its
// index row turned off. Matching is exact phrases first, then weighted keywords, then (only when an embedding model is
// configured) vector similarity for wording the keywords miss. The index is rebuilt from the registry and can be deleted
// without losing anything.
//
// The words live here, in the platform database, and are searched in the same transaction that changed them. The vectors
// live in Milvus (vector-store.ts) and follow through a queue: every change to an entry leaves a job in
// `semantic_index_jobs`, a pass embeds the text and writes or removes the vector, and a job that fails is kept, retried
// with a growing wait and finally reported as failed. Until its job completes an entry is found by its words and not by
// its meaning, and the index says how many entries are waiting: a saved definition is never reported as fully indexed
// while its vector is not there.
import { createHash, randomUUID } from "node:crypto";

import type { AnalyticsPlan } from "../../../shared/agent-platform.ts";
import { HELD_SECRET_MASK, heldSecretForms, heldSecretsState, holdsHeldSecret, readCut, scrubHeldCut, scrubHeldSecrets } from "../../../shared/redact.ts";
import { heldCutPassages } from "../../knowledge-base/held-cuts.ts";
import { heldCollapsed, heldStems, heldWords, scrubTyped } from "../held-spellings.ts";
import type { BusinessConcept, ColumnMapping, IndexJobState, IndexStatus, IndexSyncResult, KnowledgeHit, MetricDefinition, SemanticDefinition, SemanticExample } from "../../../shared/semantic.ts";
import { DOCUMENT_VERSION_CUT, type Audit } from "../audit.ts";
import type { PlatformDb } from "../db.ts";
import { PlatformError, principalLabel, type Principal } from "../principal.ts";
import { contentStems, locate, phraseStems } from "../analytics/resolver.ts";
import { collectionFor, type VectorStore } from "../vector-store.ts";
import type { Clarifications } from "./clarifications.ts";
import type { RegistryEvent, SemanticRegistry } from "./registry.ts";

type Kind = KnowledgeHit["kind"];
interface IndexRow {
  doc_id: string; kind: Kind; ref_json: string; title: string; body: string; phrases_json: string; tokens: string; embedding: Uint8Array | null; embedding_model: string | null; active: number;
  /** Hash of the text a vector is computed from. */
  content_hash: string | null;
  /** The hash and model of the vector Milvus holds for this entry, or null when it holds none. */
  vector_hash: string | null; vector_model: string | null; vector_synced_at: number | null;
}
interface JobRow { id: string; doc_id: string; op: "upsert" | "delete"; content_hash: string | null; state: IndexJobState; attempts: number; next_at: number; claim: string | null; error: string | null; updated_at: number }
interface ExampleRow {
  id: string; pattern: string; pattern_key: string; question: string; metric_definition_id: string | null; mapping_set_id: string; metric_id: string; plan_json: string;
  clarification_id: string | null; query_id: string | null; status: SemanticExample["status"]; correct: number; incorrect: number; created_by: string; created_at: number;
}

/** Vectors for texts. `null`: no embedding model is configured. A model that fails throws, so a failure is never taken for "nothing to do". */
export type Embedder = (texts: string[], kind?: "passage" | "query") => Promise<{ model: string; vectors: number[][] } | null>;

/** Cosine similarity at or above this is worth showing as a candidate. Measured on qwen3-embedding:0.6b with its query
 * instruction: questions about a glossary entry scored 0.60 to 0.76 against it, unrelated questions at most 0.46. A
 * vector match is only ever offered to the person as a choice; it never selects a metric by itself. */
export const VECTOR_FLOOR = 0.55;
const DOCUMENT_CHUNK = 800;
/** A document's title is cut to this before its version is added. */
const DOCUMENT_TITLE = 120;
/** An example keeps this much of its question. */
const EXAMPLE_CHARS = 300;
export const INDEX_COLLECTION_PREFIX = "semantic_glossary";
/** A job is tried this many times, waiting longer each time, before it is reported as failed and left for a person. */
export const INDEX_MAX_ATTEMPTS = 6;
/** A job claimed by a pass that never finished (a crash, a restart) is taken up again after this long. */
const LEASE_MS = 120_000;
const EMBED_BATCH = 32;
const UNAVAILABLE_MS = 30_000;
const JOB_RETENTION_MS = 7 * 86_400_000;
const retryAfterMs = (attempts: number) => Math.min(600_000, 5_000 * 3 ** Math.max(0, attempts - 1));
const embedText = (title: string, body: string) => `${title}. ${body}`.slice(0, 1000);
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
/** Why an entry has no vector while it holds a held value. Its job waits, no attempt counted, so it is embedded once
 * nothing it holds is held. */
const HELD_ENTRY = "The entry holds a value the server keeps secret, so it is found by its words only and has no vector.";
const HELD_RETRY_MS = 60_000;

/** The content words of a question in a fixed order: the same for "lifts completed yesterday" and "completed lifts last week". */
export const patternKeyOf = (question: string) => [...new Set(contentStems(question))].sort().join(" ");

/** A document passage's title with a held value's first part masked where it was cut: where its document's title was
 * (120), where `put` cut the whole title (200, inside a long version), or both (DECISIONS 108); null when nothing is
 * masked so. */
function titleCutHeld(row: Pick<IndexRow, "kind" | "title">): string | null {
  if (row.kind !== "document") return null;
  const first = row.title.startsWith(" (", DOCUMENT_TITLE) ? scrubHeldCut(row.title.slice(0, DOCUMENT_TITLE)) : null;
  const rest = first === null ? row.title : row.title.slice(DOCUMENT_TITLE);
  const end = row.title.length === 200 ? scrubHeldCut(rest) : null;
  return first === null && end === null ? null : (first ?? "") + (end ?? scrubHeldSecrets(rest));
}

/** Whether a document's passage holds a held value's first part where its title was cut, or ends its text with one: the
 * chunker cut there, as the Knowledge Base reads a stored passage (knowledge-base/vector-store.ts removeHeld). The last
 * passage kept of a long document has no neighbour to read the rest of the value in (DECISIONS 107, 108). */
const documentCutHeld = (row: Pick<IndexRow, "kind" | "title" | "body">) => row.kind === "document" && (titleCutHeld(row) !== null || scrubHeldCut(row.body) !== null);

/** Whether a definition's entry was put from a description or missing source the interpreter cut (to 1,000 and 500,
 * trimmed) that ends with a held value's first part: the registry reads it masked now, and the purge puts it again so
 * (DECISIONS 107, 108). Until then it gets no vector. */
const bodyCutHeld = (row: Pick<IndexRow, "kind" | "body">) => (row.kind === "concept" || row.kind === "metric")
  && [1000, 500].some((max) => readCut(row.body, max, { trimmed: true }) !== row.body);

const toBlob = (vector: number[]) => new Uint8Array(new Float32Array(vector).buffer);
const fromBlob = (blob: Uint8Array) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

export type KnowledgeIndex = ReturnType<typeof createKnowledgeIndex>;
/** Every entry of a pass's writes held a held value: nothing is left to write (their jobs were already put back). */
class Held extends Error {}

export function createKnowledgeIndex(deps: {
  platform: PlatformDb; audit: Audit; registry: SemanticRegistry; clarifications: () => Clarifications; embed?: Embedder; now?: () => number;
  /** Where vectors are kept and searched. Without it, or without an embedding model, the index matches words only. */
  vectors?: VectorStore;
  /** The embedding model in use, or null when none is chosen. Absent: whatever model the embedder answers with. */
  embeddingModel?: () => string | null;
  collectionPrefix?: string;
  /** Called when a job was queued, so a pass can be started without the caller waiting for it. */
  queued?: () => void;
  /** Whether a catalog still carries this metric in an approved version. */
  metricLive: (mappingSetId: string, metricId: string) => boolean;
}) {
  const { platform, audit, registry } = deps;
  const now = deps.now ?? Date.now;
  const ws = platform.workspaceId;
  const prefix = deps.collectionPrefix ?? INDEX_COLLECTION_PREFIX;
  let seenModel: string | null = null;
  /** Vectors of questions already embedded: the same leftover word or question does not go to the model twice. */
  const queryVectors = new Map<string, { model: string; vector: number[] }>();
  async function queryVector(asked: string): Promise<{ model: string; vector: number[] } | null> {
    // Security invariant: a value the server holds never leaves Node. A question is masked before it is embedded (a
    // masked question may match other entries than the question as typed: a vector hit is only ever offered as a choice),
    // and a vector is not kept or used when what was sent holds a value held while it was being embedded.
    const query = scrubHeldSecrets(asked);
    const known = queryVectors.get(query);
    const model = currentModel();
    if (known && (!model || known.model === model)) return known;
    const embedded = await deps.embed!([query], "query");
    if (!embedded || holdsHeldSecret(query)) return null;
    if (queryVectors.size >= 500) queryVectors.delete(queryVectors.keys().next().value!);
    const entry = { model: embedded.model, vector: embedded.vectors[0]! };
    queryVectors.set(query, entry);
    return entry;
  }
  let problem: string | null = null;
  let unavailableUntil = 0;
  const vectorsOn = () => Boolean(deps.embed && deps.vectors) && (deps.embeddingModel ? Boolean(deps.embeddingModel()) : true);
  const currentModel = () => deps.embeddingModel ? deps.embeddingModel() : seenModel;
  const rowOf = (docId: string) => platform.get<IndexRow>("SELECT * FROM semantic_index WHERE workspace_id = ? AND doc_id = ?", ws, docId);
  const LIVE = "('pending', 'processing', 'retryable')";

  /**
   * Makes sure a job exists for what Milvus should hold for this entry: its vector while it is findable, nothing once it
   * is not. A job for an earlier state of the entry is superseded, and an entry already in step gets no job at all, so
   * calling this again (a retry, a rebuild after a restart) queues nothing twice.
   */
  function enqueue(docId: string) {
    if (!vectorsOn()) return;
    const row = rowOf(docId);
    if (!row) return;
    const wanted = row.active && row.kind !== "clarification" ? row.content_hash : null;
    const op = wanted ? "upsert" : "delete";
    const live = platform.all<JobRow>(`SELECT * FROM semantic_index_jobs WHERE workspace_id = ? AND doc_id = ? AND state IN ${LIVE}`, ws, docId);
    const same = live.find((job) => job.op === op && job.content_hash === wanted);
    for (const job of live) if (job !== same) platform.run("UPDATE semantic_index_jobs SET state = 'superseded', updated_at = ? WHERE workspace_id = ? AND id = ?", now(), ws, job.id);
    const model = currentModel();
    const inStep = wanted ? row.vector_hash === wanted && (!model || row.vector_model === model) : !row.vector_hash;
    if (same || (inStep && !live.length)) return;
    platform.run("INSERT INTO semantic_index_jobs (id, workspace_id, doc_id, op, content_hash, state, attempts, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)",
      `ixj_${randomUUID()}`, ws, docId, op, wanted, now(), now(), now());
    deps.queued?.();
  }

  function put(docId: string, kind: Kind, ref: KnowledgeHit["ref"], title: string, body: string, phrases: string[]) {
    const kept = [...new Set(phrases.map((phrase) => phrase.trim()).filter(Boolean))].slice(0, 40);
    const tokens = [...new Set([...kept, title].flatMap(contentStems)), ...contentStems(body)].join(" ");
    const shownTitle = title.slice(0, 200);
    const shownBody = body.slice(0, 2000);
    platform.transaction(() => {
      platform.run(`INSERT INTO semantic_index (doc_id, workspace_id, kind, ref_json, title, body, phrases_json, tokens, active, updated_at, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(workspace_id, doc_id) DO UPDATE SET kind = excluded.kind, ref_json = excluded.ref_json, title = excluded.title, body = excluded.body, phrases_json = excluded.phrases_json,
        tokens = excluded.tokens, active = 1, updated_at = excluded.updated_at, content_hash = excluded.content_hash,
        embedding = CASE WHEN semantic_index.content_hash = excluded.content_hash THEN semantic_index.embedding ELSE NULL END
        WHERE semantic_index.workspace_id = :ws`,
      docId, ws, kind, JSON.stringify(ref), shownTitle, shownBody, JSON.stringify(kept), tokens, now(), hashOf(embedText(shownTitle, shownBody)));
      enqueue(docId);
    });
  }
  const drop = (docId: string) => {
    platform.transaction(() => {
      platform.run("UPDATE semantic_index SET active = 0, updated_at = ? WHERE workspace_id = ? AND doc_id = ? AND active = 1", now(), ws, docId);
      enqueue(docId);
    });
  };

  /** One definition's index entry, from the version in force. A definition with no approved version is not indexed. */
  function syncDefinition(id: string) {
    const approved = registry.approved(id);
    const latest = registry.get(id);
    const docId = `def:${id}`;
    if (!approved) {
      // Known to have no source: still findable, so a question about it is explained instead of answered with something else.
      if (latest?.kind === "mapping" && latest.status === "blocked") {
        const body = latest.body as ColumnMapping;
        put(docId, "concept", { definitionId: id, version: latest.version }, body.conceptKey.replace(/_/gu, " "), body.missing ?? "", []);
      } else drop(docId);
      return;
    }
    if (approved.kind === "concept") {
      const body = approved.body as BusinessConcept;
      put(docId, "concept", { definitionId: id, version: approved.version }, body.name, body.description, [body.name, body.key.replace(/_/gu, " "), ...body.synonyms]);
    } else if (approved.kind === "metric") {
      const { metric } = approved.body as MetricDefinition;
      put(docId, "metric", { definitionId: id, version: approved.version, ...(approved.mappingSetId ? { mappingSetId: approved.mappingSetId } : {}), metricId: metric.id }, metric.name, metric.description,
        [metric.name, metric.id.replace(/_/gu, " "), ...(metric.synonyms ?? [])]);
    } else if (approved.kind === "mapping" && (approved.body as ColumnMapping).value) {
      const body = approved.body as ColumnMapping;
      put(docId, "value", { definitionId: id, version: approved.version }, body.value!.label, `${body.object}.${body.column} = ${body.value!.stored}`, [body.value!.label, ...body.value!.aliases]);
    } else drop(docId);
  }

  const exampleView = (row: ExampleRow): SemanticExample => ({
    // Saved cut to EXAMPLE_CHARS: no held value's first part is shown there (DECISIONS 108).
    id: row.id, pattern: row.pattern, question: readCut(row.question, EXAMPLE_CHARS), metricDefinitionId: row.metric_definition_id, mappingSetId: row.mapping_set_id, metricId: row.metric_id,
    plan: JSON.parse(row.plan_json) as SemanticExample["plan"], clarificationId: row.clarification_id, queryId: row.query_id, status: row.status,
    feedback: { correct: row.correct, incorrect: row.incorrect }, createdBy: row.created_by, createdAt: row.created_at,
  });
  const exampleRow = (id: string) => platform.get<ExampleRow>("SELECT * FROM semantic_examples WHERE workspace_id = ? AND id = ?", ws, id);
  function syncExample(id: string) {
    const row = exampleRow(id);
    if (row?.status === "verified") put(`ex:${id}`, "example", { exampleId: id, mappingSetId: row.mapping_set_id, metricId: row.metric_id }, row.question, row.pattern, [row.question]);
    else drop(`ex:${id}`);
  }

  /** Whether the record a hit points at is approved and current, read now. `null`: it no longer exists. */
  function standing(kind: Kind, ref: KnowledgeHit["ref"]): boolean | null {
    if (kind === "document") return false;
    if (kind === "clarification") { const request = ref.clarificationId ? deps.clarifications().get(ref.clarificationId) : null; return request && ["open", "answered", "pending_approval", "conflict"].includes(request.status) ? false : null; }
    if (kind === "example") {
      const row = ref.exampleId ? exampleRow(ref.exampleId) : undefined;
      if (!row) return null;
      return row.status === "verified" && deps.metricLive(row.mapping_set_id, row.metric_id);
    }
    const approved = ref.definitionId ? registry.approved(ref.definitionId) : null;
    if (approved) return approved.version === ref.version && (approved.kind !== "metric" || !ref.mappingSetId || deps.metricLive(ref.mappingSetId, ref.metricId ?? ""));
    const latest = ref.definitionId ? registry.get(ref.definitionId) : null;
    return latest?.status === "blocked" ? false : null;
  }

  /** What an entry's text was made from, uncut and as written, read now. A held value is found here when the text only
   * has it cut (at 200, 800, 1,000 or 2,000 characters) or respelled (a key with spaces, a question's stems). */
  function sourceOf(row: IndexRow): unknown {
    const ref = JSON.parse(row.ref_json) as KnowledgeHit["ref"];
    if (ref.exampleId) return exampleRow(ref.exampleId)?.question;
    if (ref.definitionId) {
      const body = (registry.approved(ref.definitionId) ?? registry.get(ref.definitionId))?.body;
      const key = (body as Partial<ColumnMapping> | undefined)?.conceptKey;
      return [body, key ? registry.list({ kind: "concept", conceptKey: key, latest: false }).map((concept) => concept.body) : null];
    }
    if (row.kind !== "document") return null;
    // A passage is read with the ones beside it: a value held since its document was added may lie across a cut.
    const [, id, at] = row.doc_id.split(":");
    return [-1, 0, 1].map((step) => rowOf(`doc:${id}:${Number(at) + step}`)?.body ?? "").join("");
  }

  /** Whether an entry writes a value held now otherwise than masking finds it, because it was respelled before the value
   * was held: a document's passage or its title (embedded with it) with its whitespace collapsed, or a passage cut from
   * the ones beside it however many the value runs over (knowledge-base/held-cuts.ts); a long example's pattern, which keeps the stems of words its cut
   * question lost; the names of anything else, which may write a value lower-cased (a data-team subject's words). Made
   * anew for each look, from what is held then. */
  function heldRespelled(): (row: IndexRow) => boolean {
    const spelled = heldWords();
    const collapsed = heldCollapsed();
    const stemmed = heldStems();
    /** For each document looked at, the passages a held value runs into from a neighbour. */
    const cut = new Map<string, ReadonlySet<string>>();
    // Nothing listed as held: no passage is read. A scrubber that cannot list its forms leaves the passages to the exact
    // check (heldCutPassages would take them all).
    const listed = Boolean(heldSecretForms()?.length);
    const cutPassages = (id: string) => {
      let found = cut.get(id);
      if (!found) {
        // A range, not LIKE, so the primary key reads this document's rows alone (";" follows ":").
        const passages = platform.all<{ doc_id: string; body: string }>("SELECT doc_id, body FROM semantic_index WHERE workspace_id = ? AND active = 1 AND doc_id >= ? AND doc_id < ?", ws, `doc:${id}:`, `doc:${id};`)
          .sort((a, b) => Number(a.doc_id.split(":")[2]) - Number(b.doc_id.split(":")[2]));
        const left = heldCutPassages(passages.map(({ body }) => body), []); // no pages: no cut of these is a page break
        found = new Set(passages.filter((_, at) => left.has(at)).map(({ doc_id }) => doc_id));
        cut.set(id, found);
      }
      return found;
    };
    return (row) => {
      if (row.kind === "document") return collapsed(row.body) || collapsed(row.title) || (listed && cutPassages(row.doc_id.split(":")[1]!).has(row.doc_id));
      if (row.kind !== "example") return (JSON.parse(row.phrases_json) as string[]).some(spelled);
      const ref = JSON.parse(row.ref_json) as KnowledgeHit["ref"];
      // A question shorter than the cut is whole, and sourceOf reads it.
      return (ref.exampleId ? exampleRow(ref.exampleId)?.question.length ?? 0 : 0) >= EXAMPLE_CHARS && stemmed(row.body);
    };
  }

  /** Jobs for every entry whose vector in Milvus is not what it should be and that has no job yet: the queue heals itself. */
  function reconcile(): number {
    if (!vectorsOn()) return 0;
    const model = currentModel();
    const rows = platform.all<{ doc_id: string }>(`SELECT doc_id FROM semantic_index i WHERE workspace_id = ? AND (
        (active = 1 AND kind != 'clarification' AND (vector_hash IS NULL OR content_hash IS NULL OR vector_hash != content_hash${model ? " OR vector_model IS NULL OR vector_model != ?" : ""}))
        OR ((active = 0 OR kind = 'clarification') AND vector_hash IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM semantic_index_jobs j WHERE j.workspace_id = :ws AND j.doc_id = i.doc_id AND (j.state IN ${LIVE} OR (j.state = 'failed' AND j.updated_at >= i.updated_at)))
      LIMIT 2000`, ws, ...(model ? [model] : []));
    for (const { doc_id } of rows) enqueue(doc_id);
    return rows.length;
  }
  const waiting = () => platform.get<{ n: number }>(`SELECT COUNT(*) AS n FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ${LIVE}`, ws)!.n;

  /** One pass over the queue. It never throws for a model or a database that is down: that is a job's failure, recorded on the job. */
  async function pass(options: { limit?: number; force?: boolean }): Promise<IndexSyncResult> {
    const result: IndexSyncResult = { completed: 0, superseded: 0, retryable: 0, failed: 0, waiting: 0, vectors: vectorsOn() ? "on" : "off" };
    if (!vectorsOn()) return result;
    const vectors = deps.vectors!;
    reconcile();
    // A pass that died holding jobs: they are taken up again.
    platform.run("UPDATE semantic_index_jobs SET state = 'retryable', error = 'The pass that claimed this job did not finish.', next_at = ?, updated_at = ? WHERE workspace_id = ? AND state = 'processing' AND claimed_at < ?",
      now(), now(), ws, now() - LEASE_MS);
    const claim = randomUUID();
    const due = platform.all<JobRow>(`SELECT * FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ('pending', 'retryable')${options.force ? "" : " AND next_at <= ?"} ORDER BY created_at, id LIMIT ?`,
      ws, ...(options.force ? [] : [now()]), Math.min(options.limit ?? 256, 1000));
    const mine = due.filter((job) => Number(platform.run("UPDATE semantic_index_jobs SET state = 'processing', claim = ?, claimed_at = ?, attempts = attempts + 1, updated_at = ? WHERE workspace_id = ? AND id = ? AND state IN ('pending', 'retryable')",
      claim, now(), now(), ws, job.id).changes) === 1).map((job) => ({ ...job, attempts: job.attempts + 1 }));
    /** Closes a job this pass still holds. False: something superseded it while it ran, and its result is not recorded. */
    const close = (job: JobRow, state: "completed" | "superseded") => Number(platform.run("UPDATE semantic_index_jobs SET state = ?, error = NULL, updated_at = ? WHERE workspace_id = ? AND id = ? AND claim = ? AND state = 'processing'",
      state, now(), ws, job.id, claim).changes) === 1;
    let failure: string | null = null;
    const fail = (jobs: readonly JobRow[], error: unknown) => {
      failure = (error instanceof Error ? scrubHeldSecrets(error.message) : "The vector index could not be updated.").slice(0, 300);
      for (const job of jobs) {
        const state = job.attempts >= INDEX_MAX_ATTEMPTS ? "failed" : "retryable";
        if (Number(platform.run("UPDATE semantic_index_jobs SET state = ?, error = ?, next_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND claim = ? AND state = 'processing'",
          state, failure, now() + retryAfterMs(job.attempts), now(), ws, job.id, claim).changes) === 1) result[state]++;
        else result.superseded++;
      }
    };

    /** A held entry's job waits and is tried again, its attempt not counted: nothing failed. */
    let waited = 0;
    const putBack = (jobs: readonly JobRow[]) => {
      for (const job of jobs) {
        waited++;
        if (Number(platform.run("UPDATE semantic_index_jobs SET state = 'retryable', attempts = attempts - 1, error = ?, next_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND claim = ? AND state = 'processing'",
          HELD_ENTRY, now() + HELD_RETRY_MS, now(), ws, job.id, claim).changes) === 1) result.retryable++;
        else result.superseded++;
      }
    };

    // Removals first: an entry that stopped being findable leaves the vector index before anything else is written.
    const removals = new Map<string, JobRow[]>();
    for (const job of mine.filter(({ op }) => op === "delete")) {
      const row = rowOf(job.doc_id);
      if (row?.active && row.kind !== "clarification") { result.superseded += 1; close(job, "superseded"); continue; }
      const model = row?.vector_model ?? "";
      removals.set(model, [...(removals.get(model) ?? []), job]);
    }
    for (const [model, jobs] of removals) {
      try {
        if (model) await vectors.remove(collectionFor(prefix, model), ws, "glossary", jobs.map(({ doc_id }) => doc_id));
        for (const job of jobs) {
          platform.transaction(() => {
            if (!close(job, "completed")) { result.superseded++; return; }
            platform.run("UPDATE semantic_index SET vector_hash = NULL, vector_model = NULL, vector_synced_at = ? WHERE workspace_id = ? AND doc_id = ?", now(), ws, job.doc_id);
            result.completed++;
          });
        }
      } catch (error) { fail(jobs, error); }
    }

    let writes: Array<{ job: JobRow; row: IndexRow }> = [];
    for (const job of mine.filter(({ op }) => op === "upsert")) {
      const row = rowOf(job.doc_id);
      // The entry changed or went away since the job was queued: a newer job carries what is wanted now.
      if (!row || !row.active || row.kind === "clarification" || row.content_hash !== job.content_hash) { close(job, "superseded"); result.superseded++; } else writes.push({ job, row });
    }
    if (writes.length) {
      // Security invariant: a value the server holds never leaves Node. The entries were read when the pass began and it
      // awaits batch after batch, so an entry is left out, as its batch is sent and again before anything of it is stored
      // or written to Milvus, while its text or what that was made from holds a value held now: its job is put back with
      // HELD_ENTRY, and the entry is found by its words. A passage masked when its document was added waits too while any
      // value is held: a vector is never one of a masked text then. With nothing held this sends, stores and writes
      // exactly what it did.
      const isHeld = (row: IndexRow, respelled: (row: IndexRow) => boolean) => holdsHeldSecret([embedText(row.title, row.body), sourceOf(row)]) || documentCutHeld(row)
        || bodyCutHeld(row) || (row.kind === "document" && `${row.title}${row.body}`.includes(HELD_SECRET_MASK) && heldSecretsState()?.holds !== false) || respelled(row);
      const holding = (list: typeof writes) => {
        const respelled = heldRespelled();
        const held = list.filter(({ row }) => isHeld(row, respelled));
        if (held.length) { writes = writes.filter((write) => !held.includes(write)); putBack(held.map(({ job }) => job)); }
      };
      try {
        let model = currentModel();
        const cold = writes.filter(({ row }) => !row.embedding || !row.embedding_model || (model !== null && row.embedding_model !== model));
        for (let at = 0; at < cold.length; at += EMBED_BATCH) {
          const slice = cold.slice(at, at + EMBED_BATCH);
          holding(slice);
          const batch = slice.filter((write) => writes.includes(write));
          if (!batch.length) continue;
          const embedded = await deps.embed!(batch.map(({ row }) => embedText(row.title, row.body)), "passage");
          if (!embedded) throw new Error("No embedding model is configured.");
          model = embedded.model;
          holding(batch);
          batch.forEach(({ row }, index) => {
            if (!writes.some((write) => write.row === row)) return;
            row.embedding = toBlob(embedded.vectors[index]!);
            row.embedding_model = embedded.model;
            // Kept beside the text, so a lost or rebuilt collection is refilled without asking the model again.
            platform.run("UPDATE semantic_index SET embedding = ?, embedding_model = ? WHERE workspace_id = ? AND doc_id = ? AND content_hash = ?", row.embedding, embedded.model, ws, row.doc_id, row.content_hash);
          });
        }
        holding(writes);
        if (!writes.length) throw new Held();
        model ??= writes[0]!.row.embedding_model;
        if (!model || writes.some(({ row }) => row.embedding_model !== model)) throw new Error("The entries were embedded by different models; they are embedded again on the next pass.");
        seenModel = model;
        await vectors.upsert(collectionFor(prefix, model), writes.map(({ row }) => {
          const ref = JSON.parse(row.ref_json) as KnowledgeHit["ref"];
          return { entry: row.doc_id, workspaceId: ws, scope: "glossary" as const, kind: row.kind, ref: ref.definitionId ?? ref.exampleId ?? row.doc_id, version: ref.version ?? 0, hash: row.content_hash!, vector: fromBlob(row.embedding!) };
        }));
        // An entry that moved to another embedding model leaves the old model's collection.
        const moved = new Map<string, string[]>();
        for (const { row } of writes) if (row.vector_model && row.vector_model !== model) moved.set(row.vector_model, [...(moved.get(row.vector_model) ?? []), row.doc_id]);
        for (const [old, ids] of moved) await vectors.remove(collectionFor(prefix, old), ws, "glossary", ids);
        for (const { job, row } of writes) {
          platform.transaction(() => {
            if (!close(job, "completed")) { result.superseded++; return; }
            platform.run("UPDATE semantic_index SET vector_hash = ?, vector_model = ?, vector_synced_at = ? WHERE workspace_id = ? AND doc_id = ? AND content_hash = ?", row.content_hash, model, now(), ws, row.doc_id, row.content_hash);
            result.completed++;
          });
        }
      } catch (error) { if (!(error instanceof Held)) fail(writes.map(({ job }) => job), error); }
    }
    result.waiting = waiting();
    if (failure) {
      problem = failure;
      audit.record({ actor: "system:semantic-index", action: "semantic.index.sync", targetKind: "semantic_index", targetId: ws, outcome: "error",
        detail: { retryable: result.retryable, failed: result.failed, completed: result.completed, error: failure } });
    } else if (mine.length > waited) {
      problem = null; unavailableUntil = 0;
      audit.record({ actor: "system:semantic-index", action: "semantic.index.sync", targetKind: "semantic_index", targetId: ws, outcome: "allowed", detail: { completed: result.completed, superseded: result.superseded, waiting: result.waiting } });
    }
    return result;
  }
  let running: Promise<IndexSyncResult> | null = null;
  /** Runs the queue. One pass at a time: a second caller gets the pass already running. */
  function sync(options: { limit?: number; force?: boolean } = {}): Promise<IndexSyncResult> {
    running ??= pass(options).finally(() => { running = null; });
    return running;
  }

  return {
    /** Follows the registry: approved, corrected, deprecated, stale and rejected definitions each change what is findable. */
    definitionChanged(definition: SemanticDefinition, _event: RegistryEvent) { syncDefinition(definition.id); },
    /** Open questions are findable too, so a word already asked about is recognised instead of asked again. They are never authoritative. */
    clarificationChanged(request: { id: string; subject: string; question: string; status: string }) {
      if (["open", "answered", "pending_approval", "conflict"].includes(request.status)) put(`clr:${request.id}`, "clarification", { clarificationId: request.id }, request.subject, request.question, [request.subject]);
      else drop(`clr:${request.id}`);
    },
    /** Rebuilds every entry from the registry and the example library. The index holds nothing that cannot be rebuilt. */
    rebuild(): number {
      // Entries written before vectors moved to Milvus have no hash of their text yet. Document passages are not rebuilt
      // from the registry, so they are given theirs here; the text a vector is made from has not changed.
      for (const row of platform.all<IndexRow>("SELECT * FROM semantic_index WHERE workspace_id = ? AND content_hash IS NULL", ws)) {
        platform.run("UPDATE semantic_index SET content_hash = ? WHERE workspace_id = ? AND doc_id = ?", hashOf(embedText(row.title, row.body)), ws, row.doc_id);
      }
      platform.run("UPDATE semantic_index SET active = 0 WHERE workspace_id = ? AND kind != 'document'", ws);
      const ids = platform.all<{ id: string }>("SELECT DISTINCT id FROM semantic_definitions WHERE workspace_id = ?", ws);
      for (const { id } of ids) syncDefinition(id);
      for (const { id } of platform.all<{ id: string }>("SELECT id FROM semantic_examples WHERE workspace_id = ?", ws)) syncExample(id);
      for (const request of deps.clarifications().list({ status: ["open", "answered", "pending_approval", "conflict"] })) this.clarificationChanged(request);
      // What stopped being findable while the index was not looking leaves the vector index too.
      reconcile();
      return ids.length;
    },
    sync,
    /**
     * Deletes the vectors (here and in Milvus) of every entry made from a text `holds` says holds a held value, or
     * whose text changes once put again from the registry as it reads now (a description cut before its value was
     * held, DECISIONS 108), or a document passage cut so, in its title or text: they were embedded before it was held (DECISIONS 107). Their
     * jobs then index them as any entry holding a held value is, by their words only while it is held. Milvus first:
     * while it is down nothing here changes, and the next try finds them again. Returns how many entries lost a vector.
     */
    async purgeHeld(holds: (value: unknown) => boolean): Promise<number> {
      const before = new Map(platform.all<{ doc_id: string; content_hash: string | null }>("SELECT doc_id, content_hash FROM semantic_index WHERE workspace_id = ?", ws).map((row) => [row.doc_id, row.content_hash]));
      this.rebuild();
      // A document passage as the index pass reads it: with its whitespace collapsed, or cut from its neighbours (CONTINUE C1).
      const respelled = heldRespelled();
      const affected = platform.all<IndexRow>("SELECT * FROM semantic_index WHERE workspace_id = ? AND (embedding IS NOT NULL OR vector_hash IS NOT NULL)", ws)
        .filter((row) => before.get(row.doc_id) !== row.content_hash || holds([embedText(row.title, row.body), sourceOf(row)]) || documentCutHeld(row) || (row.kind === "document" && respelled(row)));
      const byModel = new Map<string, string[]>();
      for (const row of affected) if (row.vector_model) byModel.set(row.vector_model, [...(byModel.get(row.vector_model) ?? []), row.doc_id]);
      for (const [model, ids] of byModel) await deps.vectors?.removeExisting?.(collectionFor(prefix, model), ws, "glossary", ids);
      platform.transaction(() => {
        for (const { doc_id } of affected) {
          platform.run("UPDATE semantic_index SET embedding = NULL, embedding_model = NULL, vector_hash = NULL, vector_model = NULL WHERE workspace_id = ? AND doc_id = ?", ws, doc_id);
          enqueue(doc_id);
        }
      });
      return affected.length;
    },
    /** Where the vector index stands: what is in step, what waits, what failed and why. */
    status(): IndexStatus {
      const model = currentModel();
      const states = new Map(platform.all<{ state: IndexJobState; n: number }>("SELECT state, COUNT(*) AS n FROM semantic_index_jobs WHERE workspace_id = ? GROUP BY state", ws).map(({ state, n }) => [state, n]));
      const entries = platform.get<{ n: number; synced: number; at: number | null }>(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN vector_hash IS NOT NULL AND vector_hash = content_hash${model ? " AND vector_model = ?" : ""} THEN 1 ELSE 0 END), 0) AS synced,
        MAX(vector_synced_at) AS at FROM semantic_index WHERE workspace_id = ? AND active = 1 AND kind != 'clarification'`, ...(model ? [model] : []), ws)!;
      const last = platform.get<{ error: string | null }>("SELECT error FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ('retryable', 'failed') AND error IS NOT ? ORDER BY updated_at DESC LIMIT 1", ws, HELD_ENTRY);
      return {
        store: deps.vectors?.name ?? null, vectors: !vectorsOn() ? "off" : unavailableUntil > now() ? "unavailable" : "on", model, collection: model ? collectionFor(prefix, model) : null,
        entries: entries.n, synced: vectorsOn() ? entries.synced : 0,
        pending: states.get("pending") ?? 0, processing: states.get("processing") ?? 0, retryable: states.get("retryable") ?? 0, failed: states.get("failed") ?? 0,
        problem: last?.error ?? (unavailableUntil > now() ? problem : null), lastSyncedAt: entries.at,
      };
    },
    /** The jobs that have not completed, newest first, for someone working out why the index is behind. */
    jobs: (limit = 100) => platform.all<JobRow & { created_at: number }>("SELECT * FROM semantic_index_jobs WHERE workspace_id = ? AND state NOT IN ('completed', 'superseded') ORDER BY updated_at DESC LIMIT ?", ws, Math.min(limit, 500))
      .map((job) => ({ id: job.id, docId: job.doc_id, op: job.op, state: job.state, attempts: job.attempts, nextAt: job.next_at, error: job.error, updatedAt: job.updated_at })),
    /** Gives the jobs that were given up on another round of attempts. */
    retryFailed(): number {
      const changed = Number(platform.run("UPDATE semantic_index_jobs SET state = 'pending', attempts = 0, next_at = ?, updated_at = ? WHERE workspace_id = ? AND state = 'failed'", now(), now(), ws).changes);
      if (changed) deps.queued?.();
      return changed;
    },
    /**
     * Compares what Milvus holds for this workspace with what it should hold, and queues the difference: a vector with no
     * current entry is removed, and an entry whose vector is missing or of an older text is written again. This is what
     * brings back a collection that was dropped, restored from an old backup, or written while this database was not.
     */
    async repair(): Promise<{ orphans: number; missing: number }> {
      const model = currentModel();
      if (!vectorsOn() || !model) return { orphans: 0, missing: 0 };
      const collection = collectionFor(prefix, model);
      const held = new Map((await deps.vectors!.list(collection, ws, "glossary")).map(({ entry, hash }) => [entry, hash]));
      const rows = platform.all<IndexRow>("SELECT * FROM semantic_index WHERE workspace_id = ?", ws);
      const wanted = new Map(rows.filter((row) => row.active && row.kind !== "clarification").map((row) => [row.doc_id, row.content_hash]));
      const orphans = [...held.keys()].filter((entry) => !wanted.has(entry));
      if (orphans.length) await deps.vectors!.remove(collection, ws, "glossary", orphans);
      let missing = 0;
      for (const row of rows) {
        if (!row.vector_hash || row.vector_model !== model) continue;
        if (!wanted.has(row.doc_id)) { if (!held.has(row.doc_id)) platform.run("UPDATE semantic_index SET vector_hash = NULL, vector_model = NULL WHERE workspace_id = ? AND doc_id = ?", ws, row.doc_id); continue; }
        if (held.get(row.doc_id) === row.vector_hash) continue;
        platform.run("UPDATE semantic_index SET vector_hash = NULL, vector_model = NULL WHERE workspace_id = ? AND doc_id = ?", ws, row.doc_id);
        missing++;
      }
      reconcile();
      if (orphans.length || missing) audit.record({ actor: "system:semantic-index", action: "semantic.index.repair", targetKind: "semantic_index", targetId: ws, outcome: "allowed", detail: { orphans: orphans.length, missing, model } });
      return { orphans: orphans.length, missing };
    },
    /**
     * Throws away this workspace's vectors and computes them all again: after a change of embedding model, of the text
     * that is embedded, or of the collection's layout. Words keep matching throughout.
     */
    async reindex(actor: Principal | string): Promise<IndexSyncResult> {
      if (!vectorsOn()) throw new PlatformError(409, "Choose an embedding model first: without one the index matches words only and there are no vectors to rebuild.");
      const models = new Set(platform.all<{ vector_model: string | null }>("SELECT DISTINCT vector_model FROM semantic_index WHERE workspace_id = ? AND vector_model IS NOT NULL", ws).map(({ vector_model }) => vector_model!));
      const model = currentModel();
      if (model) models.add(model);
      try {
        for (const each of models) await deps.vectors!.clear(collectionFor(prefix, each), ws, "glossary");
      } catch (error) {
        throw new PlatformError(503, `The vector index could not be cleared: ${error instanceof Error ? error.message : "Milvus did not answer"}. Nothing was changed.`);
      }
      platform.transaction(() => {
        platform.run(`UPDATE semantic_index_jobs SET state = 'superseded', updated_at = ? WHERE workspace_id = ? AND state IN ${LIVE}`, now(), ws);
        platform.run("UPDATE semantic_index SET vector_hash = NULL, vector_model = NULL, embedding = NULL, embedding_model = NULL, updated_at = ? WHERE workspace_id = ?", now(), ws);
      });
      audit.record({ actor, action: "semantic.index.reindex", targetKind: "semantic_index", targetId: ws, outcome: "allowed", detail: { queued: reconcile(), models: [...models] } });
      return sync({ force: true });
    },
    /** Finished jobs older than a week are forgotten; the ones that failed are kept until someone deals with them. */
    forgetJobs: () => Number(platform.run("DELETE FROM semantic_index_jobs WHERE workspace_id = ? AND state IN ('completed', 'superseded') AND updated_at < ?", ws, now() - JOB_RETENTION_MS).changes),
    /**
     * Candidates for a question or a word, best first. `authoritative` is decided here, from the registry as it is now.
     */
    async search(query: string, options: { kinds?: readonly Kind[]; limit?: number } = {}): Promise<KnowledgeHit[]> {
      const asked = phraseStems(query);
      const content = contentStems(query);
      const rows = platform.all<IndexRow>(`SELECT * FROM semantic_index WHERE workspace_id = ? AND active = 1${options.kinds?.length ? ` AND kind IN (${options.kinds.map(() => "?").join(", ")})` : ""} LIMIT 5000`,
        ws, ...(options.kinds ?? []));
      const frequency = new Map<string, number>();
      for (const row of rows) for (const token of new Set(row.tokens.split(" "))) frequency.set(token, (frequency.get(token) ?? 0) + 1);
      const weight = (token: string) => Math.log(1 + rows.length / (1 + (frequency.get(token) ?? 0)));
      const total = content.reduce((sum, token) => sum + weight(token), 0) || 1;
      const pattern = patternKeyOf(query);
      const scored: Array<{ row: IndexRow; score: number; how: KnowledgeHit["how"] }> = [];
      for (const row of rows) {
        const phrases = JSON.parse(row.phrases_json) as string[];
        let exact = 0;
        for (const phrase of phrases) {
          const stems = phraseStems(phrase);
          const useful = stems.filter((token) => contentStems(token).length > 0).length;
          if (useful && locate(asked, stems)?.how === "exact") exact = Math.max(exact, 100 + 10 * useful);
        }
        if (row.kind === "example" && pattern && patternKeyOf(row.title) === pattern) exact = Math.max(exact, 200);
        if (exact) { scored.push({ row, score: exact, how: "exact" }); continue; }
        const tokens = new Set(row.tokens.split(" "));
        const hit = content.filter((token) => tokens.has(token));
        if (hit.length) scored.push({ row, score: 60 * hit.reduce((sum, token) => sum + weight(token), 0) / total, how: "keyword" });
      }
      // Wording the keywords miss ("how often did latches go up"): only tried when nothing matched a phrase exactly.
      // An approved phrase found in the question needs no vector search, and a vector index that is down or behind
      // costs nothing but the matches by meaning: words and exact phrases are answered from this database either way.
      // Nor is the model asked for a vector while Milvus holds nothing of this workspace to compare it with.
      if (vectorsOn() && rows.some((row) => row.vector_hash) && unavailableUntil <= now() && !scored.some(({ how }) => how === "exact")) {
        try {
          const embedded = await queryVector(query);
          if (embedded) {
            seenModel = embedded.model;
            const byId = new Map(rows.map((row) => [row.doc_id, row]));
            // Milvus is asked for this workspace's rows only; what it returns is still only an id to look up here.
            const found = await deps.vectors!.search(collectionFor(prefix, embedded.model), { workspaceId: ws, scope: "glossary", vector: embedded.vector, limit: 24, ...(options.kinds?.length ? { kinds: options.kinds } : {}) });
            for (const hit of found) {
              const row = byId.get(hit.entry);
              // A vector of an entry that is gone, or of text that has since changed, finds nothing.
              if (!row || row.content_hash !== hit.hash || hit.score < VECTOR_FLOOR) continue;
              const known = scored.find((entry) => entry.row.doc_id === row.doc_id);
              if (known && known.score >= hit.score * 60) continue;
              if (known) Object.assign(known, { score: hit.score * 60, how: "vector" as const });
              else scored.push({ row, score: hit.score * 60, how: "vector" });
            }
            problem = null;
          }
        } catch (error) {
          // Said once, then left alone for a while: a question never waits on a database or a model that is down.
          problem = (error instanceof Error ? scrubHeldSecrets(error.message) : "The vector index did not answer.").slice(0, 300);
          unavailableUntil = now() + UNAVAILABLE_MS;
          audit.record({ actor: "system:semantic-index", action: "semantic.index.search", targetKind: "semantic_index", targetId: ws, outcome: "error", detail: { error: problem } });
        }
      }
      const hits: KnowledgeHit[] = [];
      for (const { row, score, how } of scored.sort((a, b) => b.score - a.score)) {
        const ref = JSON.parse(row.ref_json) as KnowledgeHit["ref"];
        const state = standing(row.kind, ref);
        if (state === null) { drop(row.doc_id); continue; }
        // The text is cut to 400 characters here: a held value is masked before the cut, and its first part at it (DECISIONS 108).
        // `put` cuts every title to 200 characters, a document's title first to 120 before its version: no held value's first part is shown at either (DECISIONS 108).
        hits.push({ kind: row.kind, ref, title: titleCutHeld(row) ?? readCut(row.title, 200), text: readCut(scrubHeldSecrets(row.body).slice(0, 400), 400), score: Math.round(score * 10) / 10, how, authoritative: state });
        if (hits.length >= (options.limit ?? 8)) break;
      }
      return hits;
    },

    // The verified example library: questions people asked, tied to the approved metric and the plan's shape. Never SQL.
    examples: (filter: { status?: SemanticExample["status"]; limit?: number } = {}) => platform.all<ExampleRow>(
      `SELECT * FROM semantic_examples WHERE workspace_id = ?${filter.status ? " AND status = ?" : ""} ORDER BY updated_at DESC LIMIT ?`, ws, ...(filter.status ? [filter.status] : []), Math.min(filter.limit ?? 200, 500)).map(exampleView),
    /** The verified example whose content words are this question's, among the catalogs the person is granted. */
    exampleFor(question: string, granted: ReadonlyArray<{ mappingSetId: string; metricIds: readonly string[] }>): SemanticExample | null {
      const key = patternKeyOf(question);
      if (!key) return null;
      const rows = platform.all<ExampleRow>("SELECT * FROM semantic_examples WHERE workspace_id = ? AND pattern_key = ? AND status = 'verified' ORDER BY correct DESC, updated_at DESC", ws, key);
      const usable = rows.filter((row) => granted.some(({ mappingSetId, metricIds }) => mappingSetId === row.mapping_set_id && metricIds.includes(row.metric_id)));
      // Two verified examples that disagree settle nothing.
      return usable.length && usable.every((row) => row.metric_id === usable[0]!.metric_id && row.mapping_set_id === usable[0]!.mapping_set_id) ? exampleView(usable[0]!) : null;
    },
    /** Records a question against the metric that answered it. The same pattern for the same metric is one example. */
    recordExample(input: { question: string; plan: AnalyticsPlan; definitionId?: string | null; queryId?: string | null; clarificationId?: string | null; status: "candidate" | "verified" }, actor: Principal | string): SemanticExample | null {
      // Masked before its stems make the pattern (embedded with it), where a held value is no longer found.
      const question = scrubTyped(input.question);
      const key = patternKeyOf(question);
      if (!key) return null;
      const label = typeof actor === "string" ? actor : principalLabel(actor);
      const shape: SemanticExample["plan"] = {
        filters: input.plan.filters.map((filter) => "valueId" in filter ? filter.valueId : filter.column), groupBy: input.plan.groupBy ?? null, series: input.plan.series ?? null,
        time: "preset" in input.plan.time ? input.plan.time.preset : "range",
      };
      const existing = platform.get<ExampleRow>("SELECT * FROM semantic_examples WHERE workspace_id = ? AND pattern_key = ? AND mapping_set_id = ? AND metric_id = ?", ws, key, input.plan.mappingSetId, input.plan.metric);
      const id = existing?.id ?? `ex_${randomUUID()}`;
      if (existing) {
        // An example is promoted, never demoted, by being seen again.
        if (existing.status === "candidate" && input.status === "verified") platform.run("UPDATE semantic_examples SET status = 'verified', updated_at = ? WHERE workspace_id = ? AND id = ?", now(), ws, id);
      } else {
        platform.run(`INSERT INTO semantic_examples (id, workspace_id, pattern, pattern_key, question, metric_definition_id, mapping_set_id, metric_id, plan_json, clarification_id, query_id, status, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, ws, key, key, question.slice(0, EXAMPLE_CHARS), input.definitionId ?? null, input.plan.mappingSetId, input.plan.metric, JSON.stringify(shape),
        input.clarificationId ?? null, input.queryId ?? null, input.status, label, now(), now());
        audit.record({ actor, action: "semantic.example", targetKind: "semantic_example", targetId: id, outcome: "allowed", detail: { status: input.status, metric: input.plan.metric, patternHash: createHash("sha256").update(key).digest("hex").slice(0, 12) } });
      }
      syncExample(id);
      return exampleView(exampleRow(id)!);
    },
    /** A verdict on an example. Only someone who may explain the data can verify or reject one; anyone's verdict is counted. */
    reviewExample(id: string, verdict: "correct" | "incorrect", actor: Principal, authorized: boolean): SemanticExample {
      const row = exampleRow(id);
      if (!row) throw new PlatformError(404, "No such example.");
      const status = !authorized ? row.status : verdict === "correct" ? "verified" : "rejected";
      platform.run(`UPDATE semantic_examples SET ${verdict === "correct" ? "correct = correct + 1" : "incorrect = incorrect + 1"}, status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`, status, now(), ws, id);
      audit.record({ actor, action: "semantic.example.review", targetKind: "semantic_example", targetId: id, outcome: "allowed", detail: { verdict, status } });
      syncExample(id);
      return exampleView(exampleRow(id)!);
    },
    /** Examples of a metric that is no longer approved stop resolving questions. */
    staleExamples(mappingSetId: string, metricId: string): number {
      const changed = platform.run("UPDATE semantic_examples SET status = 'stale', updated_at = ? WHERE workspace_id = ? AND mapping_set_id = ? AND metric_id = ? AND status IN ('verified', 'candidate')", now(), ws, mappingSetId, metricId);
      for (const { id } of platform.all<{ id: string }>("SELECT id FROM semantic_examples WHERE workspace_id = ? AND mapping_set_id = ? AND metric_id = ?", ws, mappingSetId, metricId)) syncExample(id);
      return Number(changed.changes);
    },
    /**
     * Text from a business document (a data dictionary, a policy), as evidence to show beside a question. It is findable,
     * it is never authoritative, and it changes no definition: a document that disagrees with an approved definition is
     * something for a reviewer to read, not something that replaces it.
     */
    addDocument(input: { title: string; text: string; source: string; version: string }, actor: Principal): { id: string; chunks: number } {
      const id = createHash("sha256").update(`${input.source}|${input.version}`).digest("hex").slice(0, 20);
      for (const { doc_id } of platform.all<{ doc_id: string }>("SELECT doc_id FROM semantic_index WHERE workspace_id = ? AND active = 1 AND doc_id LIKE ?", ws, `doc:${id}:%`)) drop(doc_id);
      const chunks: string[] = [];
      let current = "";
      // Masked before it is split into passages and its whitespace collapsed, after which a held value is not found.
      for (const paragraph of scrubHeldSecrets(input.text).split(/\n\s*\n/u).map((part) => part.replace(/\s+/gu, " ").trim()).filter(Boolean)) {
        if (current && current.length + paragraph.length > DOCUMENT_CHUNK) { chunks.push(current); current = ""; }
        current = current ? `${current} ${paragraph}` : paragraph;
        while (current.length > DOCUMENT_CHUNK) { chunks.push(current.slice(0, DOCUMENT_CHUNK)); current = current.slice(DOCUMENT_CHUNK); }
      }
      if (current) chunks.push(current);
      const title = `${scrubHeldSecrets(input.title).slice(0, 120)} (${scrubHeldSecrets(input.version)})`;
      chunks.slice(0, 500).forEach((chunk, index) => put(`doc:${id}:${index}`, "document", {}, title, chunk, []));
      audit.record({ actor, action: "semantic.document", targetKind: "semantic_document", targetId: id, outcome: "allowed", detail: { chunks: Math.min(chunks.length, 500), version: scrubHeldSecrets(input.version).slice(0, DOCUMENT_VERSION_CUT) } });
      return { id, chunks: Math.min(chunks.length, 500) };
    },
  };
}

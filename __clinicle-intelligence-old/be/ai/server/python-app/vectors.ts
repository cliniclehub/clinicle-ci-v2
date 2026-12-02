// The Knowledge Base's embeddings and vector database reached from the Python app (OMB_PYTHON_VECTORS=1): Slice 4d2 of
// devops/docs/system_docs/python-backend-migration-analysis.md (spec: docs/migration/specs/slice-4d-embeddings-milvus.md).
// An Ask the app answers ranks there (routes/knowledge-ask-bridge.ts rankPermit and rankCheck), and while the app writes
// the Knowledge Base the vectors' preparation runs there. This server's own client stays for the rest (conversations'
// rankings, the views' readiness, the warm-up, any preparation the app is not given), so both runtimes write the
// knowledge_* collections (DECISIONS 95): the same ids, the same text cut, the same schema.
//
// Security invariants:
// - Off unless asked for, and off whatever the switch says while a Milvus token is configured (DECISIONS 31, QK3): the
//   app is given the vector database's address only, as its origin, never a token, a user name or a password.
// - Off too while this server's fetch takes its proxy from the environment: the app sends nothing through a proxy
//   (knowledgebase/vectors.py ProxyRefused), so its rankings and preparations would fail without a word.
// - A preparation is a call of this server's own (`s1.`, internal-call.ts) to `/internal/kb-vectors`, held in flight in
//   the `knowledge-vectors` group while it runs. Its questions (`/v1/kb-vector-*`) are answered in turn by the
//   preparation's own steps (knowledge-base/embeddings.ts knowledgePreparation): each batch's texts are given out only
//   as that batch may be sent then, and which of them may be stored is decided once their vectors are in. A distrusted
//   app is answered no further.
import type { knowledgePreparation } from "../knowledge-base/embeddings.ts";
import { DEFAULT_MILVUS_URL } from "../knowledge-base/vector-store.ts";
import { KNOWLEDGE_ASK_GROUP, KNOWLEDGE_VECTORS_GROUP, type PythonRouteGroup } from "./groups.ts";
import type { InflightRequests } from "./host.ts";
import { callApp } from "./internal-call.ts";
import { usesEnvProxy, type PythonSidecar } from "./sidecar.ts";

const VECTORS_PATH = "/internal/kb-vectors";
/** The longest one preparation's call stays open. The app bounds each request it makes; past this, this server ends the
 * call, and the next preparation goes on from what the database holds by then. */
const VECTOR_JOB_TIMEOUT_MS = 60 * 60_000;
const VECTOR_REPLY_MAX = 1024;

/** What the launch line carries (`milvus`), and what the app does: `rank` a bridged Ask's rankings (`knowledge-ask` on),
 * `prepare` the vectors (the app writes the Knowledge Base). */
export interface VectorsSettings { milvus: string; rank: boolean; prepare: boolean }

/** OMB_PYTHON_VECTORS as this server honours it: what the app does of the vectors, and why nothing when it was asked
 * and cannot be. */
export function vectorsSettings(env: NodeJS.ProcessEnv, groups: readonly Pick<PythonRouteGroup, "name">[], knowledgeWriter: "here" | "app"): { vectors: VectorsSettings | null; refusal?: string } {
  if (env.OMB_PYTHON_VECTORS?.trim() !== "1") return { vectors: null };
  const off = (refusal: string) => ({ vectors: null, refusal });
  // As defaultVectorStore reads it: an empty token is none.
  if (env.OMB_MILVUS_TOKEN) return off("a Milvus token is configured (OMB_MILVUS_TOKEN), which the app is never given");
  // Whether the app is told of a proxy at all (childEnvironment asks the same), not whether one would apply: neither the
  // proxy variables, NO_PROXY nor an address is read, and an agent's Ollama address is not known yet. Fails closed.
  if (usesEnvProxy(env)) return off("this server's fetch takes its proxy from the environment (NODE_USE_ENV_PROXY=1 or --use-env-proxy), and the app sends nothing through a proxy");
  let milvus: URL;
  try {
    milvus = new URL(env.OMB_MILVUS_URL || DEFAULT_MILVUS_URL);
  } catch {
    return off("OMB_MILVUS_URL is not an address");
  }
  if (milvus.protocol !== "http:" && milvus.protocol !== "https:") return off("OMB_MILVUS_URL is not an http address");
  if (milvus.username || milvus.password) return off("OMB_MILVUS_URL holds a user name or password, which the app is never given");
  const rank = groups.some(({ name }) => name === KNOWLEDGE_ASK_GROUP);
  const prepare = knowledgeWriter === "app";
  if (!rank && !prepare) return off("it needs knowledge-ask, or knowledge-write with knowledge-read");
  // Every call goes to the origin, whatever the address's path or query (vector-store.ts): the app is given only that.
  return { vectors: { milvus: milvus.origin, rank, prepare } };
}

/** One preparation for the app to run (routes/bot-knowledge.ts): where it embeds, and how, and the steps. */
export interface VectorJob {
  url: string;
  model: string;
  keepAlive?: number | string;
  preparation: ReturnType<typeof knowledgePreparation>;
  /** Whether the app may be given nothing more. */
  stopped(): boolean;
}

/** A preparation's questions, in turn: the job; the next batch's texts (the first time with which of the job's ids the
 * database has); which of them to store; and so on until none is left. Null refuses. */
export function preparationQuestions({ url, model, keepAlive, preparation, stopped }: VectorJob): (path: string, ask: unknown) => object | null {
  let next: "job" | "known" | "texts" | "store" | "done" = "job";
  return (path, ask) => {
    if (stopped() || typeof ask !== "object" || ask === null || Array.isArray(ask)) return null;
    const keys = Object.keys(ask);
    if (path === "/v1/kb-vector-job" && next === "job" && !keys.length) {
      next = "known";
      return { url, model, ...(keepAlive !== undefined ? { keepAlive } : {}), ids: preparation.ids };
    }
    if (path === "/v1/kb-vector-texts" && (next === "known" || next === "texts")) {
      if (next === "known") {
        const { known } = ask as { known?: unknown };
        if (keys.length !== 1 || !Array.isArray(known) || known.length !== preparation.ids.length || !known.every((one) => typeof one === "boolean")) return null;
        preparation.known(known as boolean[]);
      } else if (keys.length) {
        return null;
      }
      const texts = preparation.next();
      next = texts ? "store" : "done";
      return texts ? { texts } : { done: true };
    }
    if (path === "/v1/kb-vector-store" && next === "store" && !keys.length) {
      next = "texts";
      return { places: preparation.store() };
    }
    return null;
  };
}

/** What the app does of the vectors in this process, for the routes. */
export interface AppVectors {
  /** The app ranks a bridged Ask itself. */
  rank: boolean;
  /** Runs one preparation in the app, settling once it ends; null when the app is not ready for it. Absent unless the
   * app prepares. */
  prepare?(job: VectorJob): Promise<void> | null;
}

export function createAppVectors(settings: VectorsSettings, { sidecar, inflight, log }: {
  sidecar: Pick<PythonSidecar, "status" | "socketPath" | "signInternal">;
  inflight: InflightRequests;
  log: (line: string) => void;
}): AppVectors {
  return {
    rank: settings.rank,
    ...(settings.prepare ? {
      prepare(job: VectorJob) {
        if (sidecar.status() !== "ready") return null;
        return callApp(sidecar, inflight, {
          path: VECTORS_PATH, body: Buffer.from("{}"), timeoutMs: VECTOR_JOB_TIMEOUT_MS, replyMax: VECTOR_REPLY_MAX,
          entry: { group: KNOWLEDGE_VECTORS_GROUP, vectorQuestion: preparationQuestions(job) },
        }).then((reply) => {
          // Never content: only that it failed, and with which status.
          const status = "failed" in reply ? reply.failed : reply.status;
          if (status !== 200) log(`python-app: a preparation of the vectors failed in the app (${status})`);
        });
      },
    } : {}),
  };
}

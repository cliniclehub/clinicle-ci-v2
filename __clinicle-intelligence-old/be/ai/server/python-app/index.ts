// The Python app (be/app) beside this server: settings, the child process, the forwarding route, and the host socket
// the app asks its questions on. Off unless OMB_PYTHON_APP=1. Off, `routes` declines every request and nothing is
// started, so the server behaves exactly as it did before this module existed.
// Plan and slices: devops/docs/system_docs/python-backend-migration-analysis.md.
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { createPythonForwardRoutes, type GroupContexts, type GroupPreludes, type GroupPreparations } from "./forward.ts";
import { activeGroups, appEventsOwnerOf, AUTOMATION_APP_EVENTS_GROUP, AUTOMATION_WEBHOOKS_GROUP, KNOWLEDGE_ASK_GROUP, knowledgeWriterOf, PLATFORM_READ_GROUPS, platformWriterOf, waitsOwnerOf, webhooksOwnerOf, type PythonRouteGroup } from "./groups.ts";
import { decisionLogBytes, startPythonHost, type HostHandlers, type InflightRequests, type PythonHost } from "./host.ts";
import { createKnowledgeHolds, createKnowledgeWriterClient, type KnowledgeHolder, type KnowledgeWriterClient } from "./knowledge-writer.ts";
import { createPlatformMcpClient, type PlatformMcpClient } from "./platform-mcp.ts";
import { createPlatformTicks, type PlatformTicks } from "./platform-ticks.ts";
import { createPlatformWriterClient, type PlatformWriterClient } from "./platform-writer.ts";
import { setShadowHook } from "../shadow-hook.ts";
import { APP_EVENTS_OWNER_PATH, APP_EVENTS_REPLY_MAX } from "./app-triggers-owner.ts";
import { createShadow, shadowLibraries, type ShadowCounts } from "./shadow.ts";
import { documentEngineStatus, startAppDocumentReads, type DocumentEngineStatus } from "./document.ts";
import { startAppPdfReads, type PdfReaderSwitch } from "./pdf.ts";
import { createAppVectors, vectorsSettings, type AppVectors } from "./vectors.ts";
import { appKnowsThisNode, pythonAppSettings, startPythonSidecar, waitForEarlierPythonApp, type PythonAppSettings, type PythonAppWorkspace, type PythonSidecar } from "./sidecar.ts";
import { sidecarWaitsLink, type WaitsLink } from "./waits-owner.ts";
import { WEBHOOKS_OWNER_PATH, WEBHOOKS_REPLY_MAX } from "./webhooks-owner.ts";

export interface PythonApp {
  routes: RouteHandler;
  sidecar: PythonSidecar | null;
  /** This server's counts of each shadowed library's comparisons (skipped, dropped and failed ones too); null when
   * nothing is shadowed. */
  shadowCounts(): Record<string, ShadowCounts> | null;
  /** Who writes the Knowledge Base for the life of this process, computed once (knowledgeWriterFor): the
   * store's mode, the launch line, the forward and the host socket all take this one value. */
  knowledgeWriter: "here" | "app";
  /** Throws unless `store` was made in this process's Knowledge Base writer mode: checked once, at start. */
  assertKnowledgeWriter(store: { writer: "here" | "app" }): void;
  /** The writes this server still starts itself, handed to the app while it is the writer (knowledge-writer.ts); null
   * while the app is off. */
  knowledgeWrites: KnowledgeWriterClient | null;
  /** Who owns waits.json for the life of this process (waitsOwnerOf; "here" while the app is off), and the way to it
   * while it is the app. */
  waitsOwner: "here" | "app";
  waitsLink: WaitsLink | null;
  /** Who owns webhooks.json, and the way to it, likewise (webhooksOwnerOf). */
  webhooksOwner: "here" | "app";
  webhooksLink: WaitsLink | null;
  /** Who owns app-triggers.json, and the way to it, likewise (appEventsOwnerOf). */
  appEventsOwner: "here" | "app";
  appEventsLink: WaitsLink | null;
  /** Run before the app is stopped, while it still answers. */
  onClose(close: () => Promise<void>): void;
  /** A backup's or a move's quiet moment: while the app writes the Knowledge Base, `hold` has it finish every write it
   * began and refuse later ones until every holder let it go (`hold: false`; knowledge-writer.ts createKnowledgeHolds).
   * True when that is so, or when nothing but this server writes the store. */
  quiesceKnowledge(hold: boolean, holder: KnowledgeHolder): Promise<boolean>;
  /** Who writes agent-platform.db for the life of this process, computed once (platformWriterFor): the store's mode,
   * the launch line, the forward and the host socket all take this one value. */
  platformWriter: "here" | "app";
  /** Throws unless `store` was opened in this process's agent platform writer mode: checked once, at start. */
  assertPlatformWriter(store: { writer?: "here" | "app" }): void;
  /** The writes this server still makes outside the platform's routes, handed to the app while it is the writer
   * (platform-writer.ts); null while the app is off. */
  platformWrites: PlatformWriterClient | null;
  /** The platform's background work, run in the app on this server's timers while it is the writer (platform-ticks.ts). */
  platformTicks: PlatformTicks;
  /** A turn's governed tool call, run in the app while it is the writer (platform-mcp.ts); null while the app is off. */
  platformMcp: PlatformMcpClient | null;
  /** What the app does of the Knowledge Base's vectors (vectors.ts, OMB_PYTHON_VECTORS); null while it does none. */
  vectors: AppVectors | null;
  /** Whether the app runs with a feature group on (groups.ts featureGroup): request-auth.ts's `pythonApp`, which lets
   * staff reach a feature's routes. False while the app is off or OMB_PYTHON_ROUTES names no feature. */
  featureGroupsOn: boolean;
  /** Whether uploaded PDFs are read by the app (pdf.ts startAppPdfReads), as Settings shows it. */
  pdfReader(): PdfReaderSwitch;
  /** The document engine's state as Settings shows it: pdfReader's, or "no-docling" (document.ts). */
  documentEngineStatus(): DocumentEngineStatus;
  close(): Promise<void>;
}

const off: RouteHandler = async () => PASS;

/** The built-in `person` context (groups.ts featureGroup): whose rows a feature reads and writes. A session's person key
 * (person-key.ts), "owner" for this machine's owner, and nobody for a local program on a shared server. */
export const personContext = (auth: RequestAuth): { person: string | null } =>
  ({ person: auth.kind === "session" ? personKey(auth.session) : auth.trust === "service" ? null : "owner" });

/** Who writes the Knowledge Base, the one place it is worked out: the Python app only when it runs at all (OMB_PYTHON_APP
 * honoured, so never on Windows) and serves both the Knowledge Base's writes and its reads (it sets damaged files aside
 * as it reads them); else this server. Never from OMB_PYTHON_ROUTES itself: only from the groups it turned on. */
export function knowledgeWriterFor(settings: Pick<PythonAppSettings, "enabled">, groups: readonly Pick<PythonRouteGroup, "name">[]): "here" | "app" {
  return settings.enabled ? knowledgeWriterOf(groups) : "here";
}

/** Who writes agent-platform.db, the one place it is worked out, as knowledgeWriterFor: the Python app only when it
 * runs at all and serves both the platform's writes and its reads; else this server. */
export function platformWriterFor(settings: Pick<PythonAppSettings, "enabled">, groups: readonly Pick<PythonRouteGroup, "name">[]): "here" | "app" {
  return settings.enabled ? platformWriterOf(groups) : "here";
}

function platformWriterAssertion(platformWriter: "here" | "app") {
  return (store: { writer?: "here" | "app" }) => {
    if ((store.writer ?? "here") !== platformWriter) {
      throw new Error(`The agent platform's store is in "${store.writer ?? "here"}" mode, but its writer is "${platformWriter}": one value must decide both`);
    }
  };
}

function writerAssertion(knowledgeWriter: "here" | "app") {
  return (store: { writer: "here" | "app" }) => {
    if (store.writer !== knowledgeWriter) {
      throw new Error(`The Knowledge Base store is in "${store.writer}" mode, but its writer is "${knowledgeWriter}": one value must decide both`);
    }
  };
}

/** Answers for a group whose questions this server was not given: nothing is visible and nothing is held, so a
 * misconfiguration narrows a report to nothing rather than showing what it should not. Usage facts, live turns and
 * titles have no safe default, so a report needing them fails instead. */
const hidden = (ids: readonly string[] = []) => Object.fromEntries(ids.map((id) => [id, { exists: true, visible: false }]));
const refusingHandlers: HostHandlers = {
  visibility: (_auth, ask) => ({ filtersThreads: true, hiddenThreads: ask.threads, bots: hidden(ask.bots), routines: hidden(ask.routines), oddHidden: (ask.odd ?? []).map(() => true) }),
  scrubHeld: (texts) => texts,
  usageFacts: () => { throw new Error("this server gave the app no usage facts"); },
  threadsShown: (_auth, ask) => ({ shown: [], oddShown: ask.odd.map(() => false) }),
  traceLive: () => { throw new Error("this server gave the app no live turns"); },
  traceTitles: () => { throw new Error("this server gave the app no titles"); },
  knowledge: () => { throw new Error("this server gave the app no Knowledge Base facts"); },
  knowledgeAsk: () => { throw new Error("this server gave the app no Knowledge Base answers"); },
  knowledgeWrite: () => { throw new Error("this server gave the app no Knowledge Base writes"); },
  platform: () => { throw new Error("this server gave the app no platform facts"); },
  platformWrites: () => { throw new Error("this server gave the app no agent platform answers"); },
};

export function createPythonApp({ dataDir, env = process.env, log = (line: string) => console.warn(line), host = refusingHandlers, contexts = {}, prepare = {}, preludes = {}, workspace = {}, moveFrozen = () => false, restamp, platformStart, pdfReaderSaved, versions = process.versions }: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** A Team Cloud or hosted workspace, where the app stays off for now (sidecar.ts pythonAppSettings). */
  workspace?: Omit<PythonAppWorkspace, "bundled">;
  /** What the app may ask while it answers a request (host.ts). */
  host?: HostHandlers;
  /** Per-group facts put in the signed principal (groups.ts `context`). */
  contexts?: GroupContexts;
  /** Per-group steps this server takes before it forwards (groups.ts `prepare`). */
  prepare?: GroupPreparations;
  /** Per-group TypeScript steps run before the body is read (groups.ts `prelude`). */
  preludes?: GroupPreludes;
  /** Whether a move froze this copy (move-freeze.ts): the app, once the writer, is held still for as long. */
  moveFrozen?: () => boolean;
  /** index.ts's recheckStamp, after a forwarded write of a group marked `restamp`. */
  restamp?: () => void;
  /** What the platform's `start` tick carries (platform-ticks.ts). */
  platformStart?: () => Record<string, unknown>;
  /** features.pythonPdfReader as config.json has it now, undefined while nobody saved one. */
  pdfReaderSaved?: () => boolean | undefined;
  /** Tests only: the Node this server is taken to run on (sidecar.ts appKnowsThisNode). */
  versions?: NodeJS.ProcessVersions;
}): PythonApp {
  const settings = pythonAppSettings(env, process.platform, workspace);
  if (settings.refusal) log(`python-app: not started: ${settings.refusal}`);
  if (!settings.enabled) {
    const pdfReads = startAppPdfReads({ env, log, ...(pdfReaderSaved ? { saved: pdfReaderSaved } : {}) });
    const knowledgeWriter = knowledgeWriterFor(settings, []);
    const platformWriter = platformWriterFor(settings, []);
    return { routes: off, sidecar: null, shadowCounts: () => null, knowledgeWriter, assertKnowledgeWriter: writerAssertion(knowledgeWriter), knowledgeWrites: null, waitsOwner: "here", waitsLink: null, webhooksOwner: "here", webhooksLink: null, appEventsOwner: "here", appEventsLink: null, onClose: () => {}, quiesceKnowledge: async () => true,
      platformWriter, assertPlatformWriter: platformWriterAssertion(platformWriter), platformWrites: null,
      platformTicks: createPlatformTicks({ writer: platformWriter, sidecar: null, inflight: new Map() }), platformMcp: null, vectors: null, featureGroupsOn: false, pdfReader: pdfReads.status,
      documentEngineStatus: () => documentEngineStatus(pdfReads.status().pythonPdfReaderStatus, null), close: async () => {} };
  }
  waitForEarlierPythonApp(dataDir);
  const { groups: named, unknown, refused = [] } = activeGroups(settings.routes);
  if (unknown.length) log(`python-app: OMB_PYTHON_ROUTES names no route group: ${unknown.join(", ")}`);
  for (const { name, needs } of refused) log(`python-app: OMB_PYTHON_ROUTES names ${name} without ${needs}, which it needs: ${name} is not forwarded`);
  // Beside a Node the app has no tables for, its answers could differ from this server's: only the routes with no
  // TypeScript twin are forwarded and nothing is shadowed, so every writer, owner and vector below stays this server.
  const knownNode = appKnowsThisNode(versions);
  const groups = knownNode ? named : named.filter((group) => group.always || group.name.startsWith("feature-"));
  if (!knownNode) log(`python-app: this Node (${versions.node}, ICU ${versions.icu}, Unicode ${versions.unicode}) is none the Python app was built for: only python-health and feature routes are forwarded, and this server stays the writer and owner of every store`);
  const knowledgeWriter = knowledgeWriterFor(settings, groups);
  const waitsOwner = waitsOwnerOf(groups);
  const webhooksOwner = webhooksOwnerOf(groups);
  const appEventsOwner = appEventsOwnerOf(groups);
  const platformWriter = platformWriterFor(settings, groups);
  const inflight: InflightRequests = new Map();
  const shadowed = shadowLibraries(knownNode ? settings.shadow : []);
  const { vectors, refusal } = vectorsSettings(env, groups, knowledgeWriter);
  if (refusal) log(`python-app: OMB_PYTHON_VECTORS is off: ${refusal}`);
  const sidecar = startPythonSidecar({ settings, dataDir, env, log, versions, groups: groups.map((group) => group.name), knowledgeWriter, platformWriter, waitsOwner, webhooksOwner, appEventsOwner,
    ...(vectors ? { vectors: { milvus: vectors.milvus } } : {}),
    // The platform's port orders some strings as this server does: for the `grants` shadow and the platform's reads.
    collation: shadowed.libraries.includes("grants") || groups.some((group) => PLATFORM_READ_GROUPS.has(group.name)) });
  const closing: Array<() => Promise<void>> = [];
  let hostServer: PythonHost | null = null;
  // Listening before the child is ready: it asks only while answering a forwarded request, after its ready line.
  const hostStarted = startPythonHost({ socketPath: sidecar.hostSocketPath(), key: () => sidecar.hostKey(), inflight, handlers: host, scrubBudget: () => decisionLogBytes(dataDir), knowledgeWriter, platformWriter })
    .then((started) => { hostServer = started; })
    .catch((error: unknown) => log(`python-app: host socket not started (${error instanceof Error ? error.message : String(error)})`));
  // Slice 3: libraries checked in shadow. Their own answers are always the ones used.
  if (shadowed.unknown.length) log(`python-app: OMB_PYTHON_SHADOW names no shadowed library: ${shadowed.unknown.join(", ")}`);
  const pdfReads = startAppPdfReads({ env, log, sidecar, appRefusal: knownNode ? null : "this Node is none the Python app was built for", ...(pdfReaderSaved ? { saved: pdfReaderSaved } : {}) });
  const documentReads = knownNode ? startAppDocumentReads({ sidecar, log }) : null;
  const shadow = shadowed.libraries.length ? createShadow({ sidecar, libraries: shadowed.libraries, log }) : null;
  if (shadow) {
    setShadowHook(shadow.hook);
    log(`python-app: shadowing ${shadowed.libraries.join(", ")} (demo and synthetic data only)`);
  }
  const knowledgeWrites = createKnowledgeWriterClient({ sidecar, inflight });
  const holds = createKnowledgeHolds({ quiesce: (hold) => knowledgeWrites.quiesce(hold), frozen: moveFrozen, log });
  // A restarted app, or this server's first one on a copy already frozen, starts holding nothing.
  if (knowledgeWriter === "app") sidecar.onReady(() => void holds.reassert());
  const platformTicks = createPlatformTicks({ writer: platformWriter, sidecar, inflight, log, ...(platformStart ? { startFields: platformStart } : {}) });
  return {
    routes: createPythonForwardRoutes({
      sidecar, groups, inflight, contexts: { person: personContext, ...contexts }, prepare, preludes, knowledgeWriter, platformWriter, ...(restamp ? { restamp } : {}),
      bridges: { [KNOWLEDGE_ASK_GROUP]: {
        unanswered: (rid) => {
          const ask = host.knowledgeAsk?.();
          if (!ask) throw new Error("this server gave the app no Knowledge Base answers");
          return ask.unanswered(rid);
        },
        answersItself: (rid) => host.knowledgeAsk?.().answersItself(rid) === true,
      } },
    }),
    sidecar,
    shadowCounts: () => shadow?.counts() ?? null,
    knowledgeWriter,
    assertKnowledgeWriter: writerAssertion(knowledgeWriter),
    knowledgeWrites,
    quiesceKnowledge: async (hold, holder) => knowledgeWriter !== "app" || await holds.set(hold, holder),
    platformWriter,
    assertPlatformWriter: platformWriterAssertion(platformWriter),
    platformWrites: createPlatformWriterClient({ sidecar }),
    platformTicks,
    platformMcp: createPlatformMcpClient({ sidecar }),
    vectors: vectors ? createAppVectors(vectors, { sidecar, inflight, log }) : null,
    featureGroupsOn: groups.some((group) => group.name.startsWith("feature-")),
    pdfReader: pdfReads.status,
    documentEngineStatus: () => documentEngineStatus(pdfReads.status().pythonPdfReaderStatus, documentReads?.docling() ?? null),
    waitsOwner,
    waitsLink: waitsOwner === "app" ? sidecarWaitsLink({ sidecar, inflight }) : null,
    webhooksOwner,
    webhooksLink: webhooksOwner === "app" ? sidecarWaitsLink({ sidecar, inflight,
      to: { path: WEBHOOKS_OWNER_PATH, group: AUTOMATION_WEBHOOKS_GROUP, questions: "hookQuestion", replyMax: WEBHOOKS_REPLY_MAX } }) : null,
    appEventsOwner,
    appEventsLink: appEventsOwner === "app" ? sidecarWaitsLink({ sidecar, inflight,
      to: { path: APP_EVENTS_OWNER_PATH, group: AUTOMATION_APP_EVENTS_GROUP, questions: "appQuestion", replyMax: APP_EVENTS_REPLY_MAX } }) : null,
    onClose: (close) => { closing.push(close); },
    close: async () => {
      holds.close();
      pdfReads.stop();
      documentReads?.stop();
      platformTicks.stop();
      for (const close of closing) await close();
      if (shadow) {
        setShadowHook(null);
        await shadow.settled();
      }
      await sidecar.close();
      await hostStarted;
      await hostServer?.close();
    },
  };
}

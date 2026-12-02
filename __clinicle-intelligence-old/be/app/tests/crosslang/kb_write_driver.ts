// Runs the Node server's own Knowledge Base store for test_kb_write_parity.py and test_kb_write_rpc.py, one JSON line in
// and one out on stdin and stdout, while the tests run the Python writer (knowledgebase/writer.py) beside it:
//
// - `apply`: one write (or read) by createKnowledgeStore in its "here" mode, the store's only writer, in a folder of the
//   test's: its inputs checked first by the route's own schemas (uploadInput, knowledgeEdit, knowledgePdfName, the
//   switch's), a same-name upload answered with sameName's id as the route answers it. What it returned or threw, the
//   lines it logged (console.warn) and how many times it flushed a file (fsyncSync).
// - `keys`, `read`: what the Python writer asks the server (python-app/host.ts `/v1/kb-name-keys` and `/v1/kb-store`),
//   answered by routes/bot-knowledge.ts `write` over a store in "app" mode on the Python writer's own folder, which
//   never renames anything.
// - `limits`: the writer RPC's limits, which the app's must equal.
// - `rpc-start`, `rpc-pdf` (a document, a PDF unless it says its kind), `rpc-delete`, `rpc-stop` (test_kb_write_rpc.py): the real Python app started as this
//   server starts it (python-app/sidecar.ts, with the launch line's groups), the host socket (host.ts) with the write
//   sources behind it, and the writer RPC's client (python-app/knowledge-writer.ts).
//
// Synthetic folders only; touches nothing else.
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { format } from "node:util";

import { createKnowledgeStore, knowledgeDocumentName, knowledgeEdit, knowledgeId, knowledgePdfName, KnowledgeStoreNotWriter, LABEL_MAX, STORED_KINDS, KnowledgeStoreUnavailable, KnowledgeStoreVersionError, type KnowledgeStore } from "../../../ai/server/knowledge-base/store.ts";
import { startPythonHost, type InflightRequests, type PythonHost } from "../../../ai/server/python-app/host.ts";
import { KNOWLEDGE_WRITE_FILE_MAX, KNOWLEDGE_WRITE_HEADER_MAX, createKnowledgeWriterClient, type KnowledgeWriterClient } from "../../../ai/server/python-app/knowledge-writer.ts";
import { KNOWLEDGE_DOCUMENT_EXTENSIONS, KNOWLEDGE_DOCUMENT_LIMITS, knowledgeDocumentKind, type KnowledgeDocumentKind } from "../../../ai/shared/knowledge-document.ts";
import { startPythonSidecar, type PythonSidecar } from "../../../ai/server/python-app/sidecar.ts";
import type { RequestAuth } from "../../../ai/server/request-auth.ts";
import { CANNOT_EDIT, SWITCHED_OFF, createBotKnowledge, uploadInput, type KnowledgeWriteSources } from "../../../ai/server/routes/bot-knowledge.ts";
import { z } from "zod";
import { createInterface } from "node:readline";

const enabledInput = z.object({ enabled: z.boolean() }).strict();
const owner = { kind: "loopback", trust: "owner", scopes: ["admin", "client"] } as unknown as RequestAuth;

// Every flush and every warning of the store, counted and kept while an action runs.
let fsyncs = 0;
const realFsync = fs.fsyncSync;
fs.fsyncSync = (fd: number) => { fsyncs += 1; realFsync(fd); };
syncBuiltinESMExports();
let logs: string[] = [];
console.warn = (...args: unknown[]) => { logs.push(format(...args)); };

type Action =
  | { kind: "add"; body: unknown }
  | { kind: "addPdf"; name: string; replaces?: string; bytes: string; passages: string[]; pages: number[] }
  | { kind: "routePdf"; name: string; docKind?: KnowledgeDocumentKind; replaces?: string; bytes: string; passages: string[]; pages: number[]; labels?: string[] }
  | { kind: "addDocument"; name: string; docKind: KnowledgeDocumentKind; replaces?: string; bytes: string; passages: string[]; pages: number[]; labels?: string[] }
  | { kind: "edit"; id: string; body: unknown }
  | { kind: "remove"; id: string }
  | { kind: "enabled"; body: unknown }
  | { kind: "clearDamaged" }
  | { kind: "deleteForBot" }
  | { kind: "sameName"; name: string }
  | { kind: "list" };

function failure(error: unknown): Record<string, unknown> {
  if (error instanceof KnowledgeStoreVersionError) return { error: "newer" };
  if (error instanceof KnowledgeStoreUnavailable) return { error: "unavailable", message: error.message, code: (error.cause as { code?: string } | undefined)?.code ?? null };
  if (error instanceof KnowledgeStoreNotWriter) return { error: "not-writer" };
  const code = (error as { code?: unknown } | null)?.code;
  return { error: "thrown", code: typeof code === "string" ? code : null };
}

function act(store: KnowledgeStore, bot: string, action: Action): unknown {
  switch (action.kind) {
    case "add": {
      const input = uploadInput.safeParse(action.body);
      if (!input.success) return { invalid: true };
      const { replaces, ...file } = input.data;
      const result = store.add(bot, file, replaces);
      return result === "same-name" ? { result, documentId: store.sameName(bot, file.name) ?? null } : { result };
    }
    case "addPdf": {
      // The PDF route's checks of its query, then addPdf with what pdf.js read.
      const name = knowledgePdfName.safeParse(action.name);
      if (!name.success || (action.replaces !== undefined && !knowledgeId.safeParse(action.replaces).success)) return { invalid: true };
      const bytes = Buffer.from(action.bytes, "base64");
      const result = store.addPdf(bot, { name: name.data, bytes, passages: action.passages, pages: action.pages }, action.replaces);
      return result === "same-name" ? { result, documentId: store.sameName(bot, name.data) ?? null } : { result };
    }
    case "addDocument": {
      // The document route's checks of its query (its name of its kind), then addDocument with what was read.
      const name = knowledgeDocumentName.safeParse(action.name);
      if (!name.success || knowledgeDocumentKind(name.data) !== action.docKind || (action.replaces !== undefined && !knowledgeId.safeParse(action.replaces).success)) return { invalid: true };
      const bytes = Buffer.from(action.bytes, "base64");
      const result = store.addDocument(bot, { name: name.data, kind: action.docKind, bytes, passages: action.passages, pages: action.pages, ...(action.labels ? { labels: action.labels } : {}) }, action.replaces);
      return result === "same-name" ? { result, documentId: store.sameName(bot, name.data) ?? null } : { result };
    }
    case "routePdf": {
      // The PDF route once pdf.js read the file (routes/bot-knowledge.ts): the right to edit and the switch checked
      // again, then addPdf, then the answer `uploaded` gives (same-name with sameName's id).
      if (bot.startsWith("gone") || bot.startsWith("view")) return { status: 403, body: CANNOT_EDIT };
      if (!store.enabled(bot)) return { status: 409, body: SWITCHED_OFF };
      return action.docKind === undefined ? act(store, bot, { ...action, kind: "addPdf" }) : act(store, bot, { ...action, docKind: action.docKind, kind: "addDocument" });
    }
    case "edit": {
      const input = knowledgeEdit.safeParse(action.body);
      if (!input.success) return { invalid: true };
      return store.edit(bot, action.id, input.data);
    }
    case "remove": return { result: store.remove(bot, action.id) };
    case "enabled": {
      const input = enabledInput.safeParse(action.body);
      if (!input.success) return { invalid: true };
      store.setEnabled(bot, input.data.enabled);
      return { result: null };
    }
    case "clearDamaged": return { result: store.clearDamaged(bot) };
    case "deleteForBot": store.deleteForBot(bot); return { result: null };
    case "sameName": return { result: store.sameName(bot, action.name) ?? null };
    case "list": return { result: store.list(bot) };
  }
}

/** routes/bot-knowledge.ts `write` over a store in "app" mode on `dir`: what the server answers the Python writer. */
const writeSources = new Map<string, KnowledgeWriteSources>();
function sourcesFor(dir: string): KnowledgeWriteSources {
  let found = writeSources.get(dir);
  if (!found) {
    found = createBotKnowledge({
      knowledge: createKnowledgeStore(dir, { writer: "app" }), exists: (botId) => !botId.startsWith("gone"), levelOf: (_auth, botId) => (botId.startsWith("view") ? "chat" : "edit"),
      sharedWorkspace: false, writer: () => null,
    }).write;
    writeSources.set(dir, found);
  }
  return found;
}

interface Rpc { sidecar: PythonSidecar; host: PythonHost; client: KnowledgeWriterClient; inflight: InflightRequests; logs: string[] }
let rpc: Rpc | null = null;

const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
out({ ready: true });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line) continue;
  const ask = JSON.parse(line) as Record<string, unknown> & { op: string };
  if (ask.op === "apply") {
    const store = createKnowledgeStore(ask.dir as string);
    fsyncs = 0;
    logs = [];
    let answer: unknown;
    try {
      answer = act(store, ask.bot as string, ask.action as Action);
    } catch (error) {
      answer = failure(error);
    }
    out({ answer, logs, fsyncs });
  } else if (ask.op === "limits") {
    out({ headerMax: KNOWLEDGE_WRITE_HEADER_MAX, fileMax: KNOWLEDGE_WRITE_FILE_MAX, limits: KNOWLEDGE_DOCUMENT_LIMITS, labelMax: LABEL_MAX, extensions: KNOWLEDGE_DOCUMENT_EXTENSIONS, storedKinds: STORED_KINDS });
  } else if (ask.op === "keys") {
    out({ keys: sourcesFor("/nowhere").nameKeys(ask.names as string[]) });
  } else if (ask.op === "read") {
    logs = [];
    const answer = sourcesFor(ask.dir as string).store(ask.bot as string, ask.digest as string);
    out({ answer, logs });
  } else if (ask.op === "rpc-start") {
    // The app as this server starts it, the host socket it asks, and the writer RPC's client, over `dir`.
    const inflight: InflightRequests = new Map();
    const appLogs: string[] = [];
    const dir = ask.dir as string;
    // One value, as python-app/index.ts gives it: the store's mode, the launch line and the host socket.
    const knowledgeWriter = ask.knowledgeWriter === "app" ? "app" : "here";
    const sidecar = startPythonSidecar({
      settings: { python: ask.python as string, appDir: ask.appDir as string }, dataDir: dir, groups: ask.groups as string[], knowledgeWriter,
      env: { PATH: process.env.PATH, HOME: process.env.HOME }, log: (text) => appLogs.push(text),
    });
    const write = createBotKnowledge({
      knowledge: createKnowledgeStore(dir, { writer: knowledgeWriter }),
      exists: (botId) => !botId.startsWith("gone"), levelOf: (_auth, botId) => (botId.startsWith("view") ? "chat" : "edit"), sharedWorkspace: false, writer: () => null,
    }).write;
    const host = await startPythonHost({
      socketPath: sidecar.hostSocketPath(), key: () => sidecar.hostKey(), inflight, knowledgeWriter,
      handlers: {
        visibility: () => { throw new Error("unused"); }, scrubHeld: (texts) => texts, usageFacts: () => ({}),
        threadsShown: () => ({ shown: [], oddShown: [] }), traceLive: () => ({ turns: [], bots: {} }), traceTitles: () => ({ titles: [] }),
        knowledge: () => { throw new Error("unused"); }, knowledgeWrite: () => write,
      },
    });
    rpc = { sidecar, host, client: createKnowledgeWriterClient({ sidecar, inflight }), inflight, logs: appLogs };
    out({ ready: await sidecar.whenReady(20_000), inflight: inflight.size });
  } else if (ask.op === "rpc-pdf") {
    logs = [];
    let answer: unknown;
    try {
      answer = await rpc!.client.addDocument(owner, `/api/bots/${ask.bot as string}/knowledge/${ask.docKind === undefined ? "pdf" : "document"}`, {
        bot: ask.bot as string, name: ask.name as string, kind: (ask.docKind as KnowledgeDocumentKind | undefined) ?? "pdf", ...(ask.replaces !== undefined ? { replaces: ask.replaces as string } : {}),
        passages: ask.passages as string[], pages: ask.pages as number[], ...(ask.labels !== undefined ? { labels: ask.labels as string[] } : {}), bytes: Buffer.from(ask.bytes as string, "base64"),
      });
    } catch (error) {
      answer = failure(error);
    }
    out({ answer, logs, inflight: rpc!.inflight.size });
  } else if (ask.op === "rpc-delete") {
    let answer: unknown = { result: null };
    try {
      await rpc!.client.deleteBot(ask.bot as string);
    } catch (error) {
      answer = { error: error instanceof Error ? error.message : String(error) };
    }
    out({ answer });
  } else if (ask.op === "rpc-stop") {
    // What the app logged (its stderr, as this server relays it), once it has stopped.
    const stopped = rpc?.logs ?? [];
    if (rpc) {
      await rpc.sidecar.close();
      await rpc.host.close();
      rpc = null;
    }
    out({ stopped: true, logs: stopped });
  } else if (ask.op === "end") break;
}
if (rpc) {
  await rpc.sidecar.close();
  await rpc.host.close();
}

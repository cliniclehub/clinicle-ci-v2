// Runs the Node server's own approval decisions over every combination of the dimensions it is given, for
// tests/contract/test_approval_matrix_golden.py: levels under each default and ceiling, what each engine supports,
// a Chief's delegated level, the verdict for each tool and context, the safety floor, the read-and-draft refusals and
// the "Not asked" answer. OMB_DATA_DIR is a folder of the test's own (the floor writes its decision rows there).
//
// stdin: the dimensions (see approval matrix test). stdout: one object of tables, in the order of the dimensions.
import { readFileSync } from "node:fs";

import * as auto from "../../../ai/server/auto-approve.ts";
import { DATA_DIR } from "../../../ai/server/config.ts";
import { flushDecisionLog, readDecisions } from "../../../ai/server/decision-log.ts";
import { BUILT_IN_DRIVERS } from "../../../ai/server/drivers/builtIn.ts";
import { createDelegatedLevel } from "../../../ai/server/host/delegated-level.ts";
import { createLiveApprovalMode } from "../../../ai/server/host/live-approval.ts";
import { createQuestionRouting } from "../../../ai/server/host/question-routing.ts";
import { providerMcpTool, providerToolAllowKey } from "../../../ai/server/provider-tool-allow.ts";
import { createReadAndDraft } from "../../../ai/server/read-and-draft.ts";
import { runtimeRequestCardFields } from "../../../ai/server/request-card.ts";
import { createRoomTurnLevels } from "../../../ai/server/room-turn-level.ts";
import * as floor from "../../../ai/server/safety-floor-gate.ts";
import { floorReading, floorVerdict } from "../../../ai/server/safety-floor.ts";
import * as levels from "../../../ai/shared/approval-mode.ts";
import { isOutboundTool } from "../../../ai/shared/outbound.ts";

type Mode = levels.ApprovalMode;
const input = JSON.parse(readFileSync(0, "utf8")) as {
  modes: Mode[]; tools: string[]; ceilings: Mode[]; defaults: Mode[]; shapes: Record<string, unknown>[];
  questions: string[]; commands: string[]; frames: unknown[]; routes: [string, string][]; events: Record<string, unknown>[];
};
// The stand-in adapters answer at once and nothing here does I/O, so one macrotask later every continuation has run.
const settle = () => new Promise((resolve) => setImmediate(resolve));
const kinds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind).sort();
const code = (value: string | null | undefined) => value ?? "-";

// --- levels --------------------------------------------------------------------------------------------------------
const levelTable: Record<string, string> = {};
for (const standard of input.defaults) {
  for (const ceiling of input.ceilings) {
    levels.setDefaultApprovalMode(standard);
    levels.setApprovalCeiling(ceiling);
    levelTable[`default ${standard}, ceiling ${ceiling}`] = input.shapes.map((shape) => {
      const mode = levels.approvalModeFor(shape);
      return `${mode}/${auto.approvalModeForOrigin(mode, { peerInitiated: true })}`;
    }).join(" ");
  }
}
levels.setDefaultApprovalMode(levels.DEFAULT_APPROVAL_MODE);
levels.setApprovalCeiling("full");

const engines = Object.fromEntries([...kinds, "-"].map((kind) => {
  const driver = kind === "-" ? undefined : kind;
  return [kind, {
    supports: input.modes.filter((mode) => levels.supportsApprovalMode(driver, mode)).join(" "),
    nativeReview: levels.hasNativeAutoReview(driver),
    // Per mode, a bit per destination engine.
    switchNeedsAsk: input.modes.map((mode) => kinds.map((to) => (levels.modelSwitchNeedsAsk(mode, driver, to) ? "1" : "0")).join("")),
  }];
}));
const within = input.modes.map((level) => input.modes.map((limit) => (levels.levelWithin(level, limit) ? "1" : "0")).join(""));

// A Chief's level handed down: per recipient engine, sender mode x same bot x recipient mode (senderIsChief), and none otherwise.
const delegated: Record<string, string> = {};
let notChief = 0;
for (const kind of [...kinds, "-"]) {
  delegated[kind] = input.modes.map((senderMode) => [false, true].map((sameBot) => input.modes.map((recipientMode) => {
    const of = (senderIsChief: boolean) => auto.delegatedApprovalMode({ senderIsChief, senderMode, sameBot, recipientMode, recipientDriverKind: kind === "-" ? undefined : kind });
    if (of(false) !== null) notChief += 1;
    return code(of(true));
  }).join(",")).join(";")).join("|");
}

// --- the verdict ---------------------------------------------------------------------------------------------------
const FLAGS = ["requiresExplicitApproval", "commandAllowed", "toolAllowed", "ownFilesRead"] as const;
const contexts = Array.from({ length: 16 }, (_, bits) => Object.fromEntries(FLAGS.map((flag, i) => [flag, Boolean(bits & (1 << i))])));
const chips: Record<string, string> = {};
const verdicts: Record<string, string> = {};
for (const mode of input.modes) {
  for (const tool of input.tools) {
    verdicts[`${mode} ${tool}`] = [undefined, ...contexts].map((context) => {
      const verdict = auto.autoVerdict(mode, tool, context);
      if (verdict.approve) chips[verdict.source] ??= verdict.approve.replace(tool, "<tool>");
      if (verdict.approve && verdict.approve !== chips[verdict.source]!.replace("<tool>", tool)) throw new Error(`a second chip text for ${verdict.source}`);
      return verdict.approve ? `+${verdict.source}` : verdict.source;
    }).join(" ");
  }
}
const SOURCES = ["full-access", "command-allowlist", "tool-allowlist", "web-search", "own-files", "native-approval", "explicit-approval-block", "outbound-guard", "safety-floor", "no-grant", undefined] as const;
const held = SOURCES.flatMap((source) => [true, false].map((permission) => [code(source), permission, code(auto.approvalHeldNote({ source, permission })), code(auto.approvalHeldReason({ source, permission }))]));
const undelivered = (["rejected", "failed"] as const).flatMap((outcome) => SOURCES.slice(0, -1).map((source) => [outcome, source, auto.undeliveredApprovalTool(outcome, source!)]));
const delivered: unknown[] = [];
for (const respond of ["allowed-once", "rejected", "unavailable", "throws", "no-adapter"]) {
  for (const turnId of ["turn-1", undefined]) {
    for (const current of [true, false]) {
      const calls: string[] = [];
      const adapter = respond === "no-adapter" ? undefined : {
        respondToRequest: async (...args: unknown[]) => { calls.push(`respond ${JSON.stringify(args)}`); if (respond === "throws") throw new Error("gone"); return respond as never; },
        interruptTurn: async (...args: unknown[]) => { calls.push(`interrupt ${JSON.stringify(args)}`); },
      };
      const outcome = await auto.deliverFullAccessApproval(adapter, "thread-1", "request-1", turnId, () => current);
      delivered.push({ respond, turnId: code(turnId), current, outcome, calls });
    }
  }
}
const tools = input.tools.map((tool) => ({
  tool, outbound: isOutboundTool(tool), mcp: providerMcpTool(tool),
  keys: [["claude", { url: "http://127.0.0.1:9/mcp" }], ["claude", { url: "http://127.0.0.1:9/other" }], ["", {}]].map(([instance, config]) => providerToolAllowKey(instance as string, tool, config)),
}));
const cards = input.events.flatMap((event) => [true, false].flatMap((permission) => [true, false].map((guestDriven) =>
  runtimeRequestCardFields(event as never, { permission, guestDriven, commandAllowlist: { command: "ls" } as never, allowKey: "provider-tool:key", held: "held words", heldCode: "approval.held.native" }))));

// --- a Chief's level through a chain of hand-offs, a room turn, and the live level --------------------------------
const chains: unknown[] = [];
for (const chiefMode of input.modes) {
  for (const own of input.modes) {
    for (const kind of ["claudeAgent", "codex", "kimiAgent"]) {
      for (const variant of ["direct", "grandchild", "guest", "no-level", "to-chief", "from-self", "no-chief"]) {
        const bots: Record<string, Record<string, unknown>> = {
          chief: { id: "chief", name: "Lead", chiefOfStaff: variant !== "no-chief", approvalMode: chiefMode },
          middle: { id: "middle", name: "Middle", approvalMode: "ask" },
          mate: { id: "mate", name: "Mate", approvalMode: own },
        };
        const patched: unknown[] = [];
        const said: unknown[] = [];
        const nodes: Record<string, { botId: string; threadId: string; parentId?: string }> = { root: { botId: "chief", threadId: "t-chief" }, mid: { botId: "middle", threadId: "t-middle", parentId: "root" } };
        const level = createDelegatedLevel({
          store: {
            bot: (id: string) => bots[id] as never, projectBotForTask: (id: string) => bots[id] as never,
            taskByThread: () => undefined, patchTask: (...args: unknown[]) => { patched.push(args); }, appendMessage: (...args: unknown[]) => { said.push(args); return {} as never; },
          } as never,
          node: (id) => nodes[id],
          sourceLevel: (id) => bots[id]!.approvalMode as Mode,
          turnLevel: (bot, peer) => auto.approvalModeForOrigin(bot.approvalMode as Mode, { peerInitiated: peer }),
          driverKind: () => kind,
          guestDriven: () => variant === "guest",
          handsNoLevel: () => variant === "no-level",
        });
        const source = variant === "grandchild" ? nodes.mid : variant === "from-self" ? { botId: "mate", threadId: "t-self" } : nodes.root;
        const target = variant === "to-chief" ? "chief" : "mate";
        const from = variant === "grandchild" ? "middle" : variant === "from-self" ? "mate" : "chief";
        level.apply(bots[from] as never, variant === "grandchild" ? "t-middle" : variant === "from-self" ? "t-self" : "t-chief", variant === "grandchild" ? "mid" : undefined, bots[target] as never, "t-work");
        chains.push({
          chiefMode, own, kind, variant, patched, said,
          room: level.roomTurn(bots[target] as never, "t-room", source),
          person: level.roomTurn(bots[target] as never, "t-room", undefined),
          record: level.levelOf({ botId: target, threadId: "t-work" } as never, source),
          group: level.levelOf({ botId: target, threadId: "t-room", groupId: "g" } as never, source),
        });
      }
    }
  }
}
const live: unknown[] = [];
const saved: Record<string, unknown> = { id: "mate", approvalMode: "ask", modelSelection: { instanceId: "saved" } };
const liveMode = createLiveApprovalMode({ store: { projectBotForTask: (_: string, thread: string) => (thread === "gone" ? undefined : saved) } as never, turnLevel: (bot, peer) => `${bot.approvalMode} on ${bot.modelSelection.instanceId}${peer ? " peer" : ""}` as never });
const running = { id: "mate", approvalMode: "full", modelSelection: { instanceId: "running" } } as never;
live.push(liveMode(running, "t", false), liveMode(running, "gone", true));
saved.approvalMode = "full";
live.push(liveMode(running, "t", false));
const rooms = createRoomTurnLevels();
const first = rooms.dispatched("room", "mate", "full");
live.push(rooms.forRequest("room", "mate", () => "ask"), rooms.forRequest("room", "other", () => "ask"), rooms.forRequest("other", "mate", () => "edits"));
const second = rooms.dispatched("room", "mate", "auto");
first();
live.push(rooms.forRequest("room", "mate", () => "ask"));
second();
live.push(rooms.forRequest("room", "mate", () => "ask"));

// --- "Not asked" ---------------------------------------------------------------------------------------------------
const notAsked: unknown[] = [];
let notAskedText = "";
for (const variant of ["handed on", "no work", "no parent", "parent gone", "outside", "private", "queued", "other bot"]) {
  const child = { id: "child", botId: variant === "other bot" ? "other" : "mate", threadId: "t-work", status: variant === "queued" ? "queued" : "running", ...(variant === "no parent" ? {} : { parentId: "parent" }), ...(variant === "outside" ? { origin: { kind: "outside" } } : {}) };
  const routing = createQuestionRouting({ active: () => (variant === "no work" ? [] : [child]), node: () => (variant === "parent gone" ? undefined : { id: "parent" }), keptPrivate: () => variant === "private", store: { bot: () => ({ name: "Lead" }) } } as never);
  for (const level of input.modes) {
    for (const question of input.questions) {
      const answer = routing.notAsked({ botId: "mate", threadId: "t-work", level, question });
      if (answer !== undefined) notAskedText = answer;
      notAsked.push(answer === undefined ? 0 : answer === notAskedText ? 1 : answer);
    }
  }
}

// --- read-and-draft ------------------------------------------------------------------------------------------------
const confined: unknown[] = [];
for (const access of ["read-and-draft", undefined]) {
  for (const requestType of ["permission", "question"]) {
    for (const respond of ["answered", "unavailable", "throws", "no-adapter"]) {
      for (const turnId of ["turn-1", undefined]) {
        for (const stale of [false, true]) {
          const calls: unknown[] = [];
          const draft = createReadAndDraft({
            runFor: () => ({ access, threadId: "t-run", checkKey: "key" }) as never,
            adapter: () => respond === "no-adapter" ? undefined : {
              respondToRequest: async (...args: unknown[]) => { calls.push(["respond", ...args]); if (respond === "throws") throw new Error("gone"); return respond as never; },
              interruptTurn: async (...args: unknown[]) => { calls.push(["interrupt", ...args]); },
            },
            stale: () => stale, decide: (row) => calls.push(["decide", row]), release: (thread) => calls.push(["release", thread]),
            mayDraft: () => true, drafted: () => {},
          });
          const took = draft.answers({ threadId: "t-run", requestId: "r", requestType, tool: "Bash", summary: "s".repeat(200), turnId } as never, { id: "b", name: "Mate", modelSelection: { instanceId: "claude" } }, (message) => calls.push(["say", message]));
          await settle();
          confined.push({ access: code(access), requestType, respond, turnId: code(turnId), stale, took, calls });
        }
      }
    }
  }
}
const guarded: unknown[] = [];
for (const [run, may] of [[true, true], [true, false], [false, false]] as const) {
  const calls: unknown[] = [];
  const draft = createReadAndDraft({
    runFor: () => (run ? ({ access: "read-and-draft", threadId: "t-run", checkKey: "key" }) as never : null), adapter: () => undefined, stale: () => false,
    decide: (row) => calls.push(["decide", row.tool, row.source, row.rule]), release: () => {}, mayDraft: () => may, drafted: (key, thread) => calls.push(["drafted", key, thread]),
  });
  const bot = { id: "b", name: "Mate" };
  guarded.push({
    run, may,
    routes: input.routes.map(([method, path]) => draft.refusesRoute(bot, "t-run", method, path)),
    frames: input.frames.map((frame) => draft.refusesConnectorCall(bot, "t-run", frame)),
    calls,
  });
}

// --- the safety floor (item 3) -------------------------------------------------------------------------------------
const request = (command: string) => ({ threadId: "t", requestId: "r", tool: "Bash", summary: command.slice(0, 200), command: undefined, commandLine: command, turnId: "turn-1" });
const commands = [...input.commands, `echo ${"a".repeat(32 * 1024)}`];
const floorTables: Record<string, unknown> = {};
for (const [name, enabled, platform] of [["linux on", true, "linux"], ["darwin on", true, "darwin"], ["windows on", true, "win32"], ["off", false, "linux"]] as const) {
  floor.bindSafetyFloor(() => ({ safetyFloor: { enabled } }), floorReading, platform);
  floorTables[name] = commands.map((command) => ({
    block: code(floor.safetyFloorBlock(command)?.rule),
    clears: floor.safetyFloorClears(command),
    // Every automatic allow, whatever its source, and a card for a person: held alike.
    held: [...new Set(input.modes.flatMap((mode) => contexts.map((context) => {
      const verdict = auto.autoVerdict(mode, "Bash", context);
      const after = floor.heldAtSafetyFloor(request(command) as never, verdict);
      return `${verdict.approve ? "allow" : "card"}>${after.approve ? "allow" : after.source === "safety-floor" ? "held" : "card"}`;
    })))].sort(),
  }));
}
const reading = commands.map((command) => ({ posix: floorVerdict(command, "linux", "/home/synthetic"), mac: floorVerdict(command, "darwin", "/Users/synthetic") }));
floor.bindSafetyFloor(() => ({ safetyFloor: { enabled: true } }), floorReading, "linux");
const denials: unknown[] = [];
for (const [index, command] of ["rm -rf /", "ls", "mkfs.ext4 /dev/sda1"].entries()) {
  for (const respond of ["answered", "throws", "no-adapter"]) {
    for (const current of [true, false]) {
      const calls: unknown[] = [];
      const denied = floor.denyAtSafetyFloor({
        event: { ...request(command), threadId: `t-${index}-${respond}-${current}` } as never, requestId: "r", bot: { id: "b", name: "Mate" },
        adapter: respond === "no-adapter" ? undefined : {
          respondToRequest: async (_thread: string, _request: string, decision: unknown) => { calls.push(["respond", decision]); if (respond === "throws") throw new Error("gone"); return "allowed-once" as never; },
          interruptTurn: async () => { calls.push(["interrupt"]); },
        },
        isCurrent: () => current, say: (message) => calls.push(["say", message]), release: () => calls.push(["release"]),
      });
      await settle();
      denials.push({ command, respond, current, denied, calls });
    }
  }
}
await flushDecisionLog(DATA_DIR);
const denialRows = readDecisions(DATA_DIR, 1000).map(({ at: _at, ...row }) => row);

process.stdout.write(JSON.stringify({
  kinds, levelTable, engines, within, delegated, notChief, verdicts, chips, held, undelivered, delivered, tools, cards, chains, live,
  notAsked, notAskedText, confined, guarded, floorTables, reading, denials, denialRows,
}));

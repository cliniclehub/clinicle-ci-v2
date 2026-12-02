// The whole app in Arabic, right to left, one disposable home: the real entry
// (main.tsx) on a fake-engine server seeded with Arabic and English names,
// titles and replies, unread bots, a routine and an approval holding a command.
// `--fixture <url>` mounts only, on a fixture server this script printed.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { removeTempDir } from "../../../be/ai/server/testing/cleanup.ts";
import { launchVerificationServer, runControlOmb } from "./control-omb.ts";
import { fixtureApi, mountPreview, parkUntilSignal, REPO_ROOT, type MountedPreview } from "./testing/preview-fixture.ts";

/** The live app's ports: nothing here may reach them. */
const LIVE_PORTS = [8799, 8800];
const PROBE = "Probe";
const RECEPTION = "مساعد الاستقبال";
const APPROVAL_COMMAND = "cd /tmp/x/";

const ARABIC_REPLY = [
  "## ملخص مواعيد الأسبوع",
  "",
  "راجعت جدول العيادة، والنتيجة أن `syncCalendar()` تتأخر 340ms في كل مزامنة.",
  "",
  "- ثلاثة مواعيد بلا تأكيد",
  "- موعدان متداخلان يوم الثلاثاء",
  "- رسالة تذكير لم تُرسل",
  "",
  "| اليوم | المواعيد | المؤكدة |",
  "| --- | --- | --- |",
  "| الأحد | 12 | 10 |",
  "| الاثنين | 9 | 9 |",
  "| الثلاثاء | 14 | 11 |",
  "",
  "شغّل هذا الأمر لإعادة المزامنة:",
  "",
  "```sh",
  "pnpm calendar:sync --clinic main --force",
  "```",
  "",
  "ثم تحقق من الملف `logs/sync.txt`.",
].join("\n");

const ENGLISH_REPLY = [
  "## Weekly schedule summary",
  "",
  "`syncCalendar()` owns the delay: 340ms per sync. Run `pnpm calendar:sync` to retry.",
  "",
  "- three unconfirmed appointments",
  "- two overlapping slots on Tuesday",
].join("\n");

const THREAD_TITLES = [
  "مراجعة مواعيد الأسبوع", "Weekly schedule review", "متابعة نتائج المختبر", "Lab results follow-up",
  "تحديث سجل المريض", "Update the patient record", "رسائل التذكير بالمواعيد", "Appointment reminder texts",
  "جرد مستلزمات العيادة", "Clinic supplies count", "ملخص اجتماع الفريق", "Team meeting summary",
];

/** Why OMB_TEST_PORTS may not be used, or null: a range holding a live port could land the fixture on it. */
export function portRangeRefusal(range: string | undefined): string | null {
  const match = /^(\d+)-(\d+)$/.exec(range?.trim() ?? "");
  if (!match) return null;
  const live = LIVE_PORTS.find((port) => port >= Number(match[1]) && port <= Number(match[2]));
  return live === undefined ? null : `OMB_TEST_PORTS=${range!.trim()} holds ${live}, the live app's port; use 19900-19999`;
}

/** The fixture server a `--fixture` mount may proxy to: a printed 127.0.0.1 url, never the live app. */
export function fixtureServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--fixture takes the printed url of this script's fixture server, not ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error(`--fixture must be an http://127.0.0.1 fixture server, not ${raw}`);
  if (!url.port || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new Error(`--fixture takes the printed url of this script's fixture server (http://127.0.0.1:PORT), not ${raw}`);
  }
  if (LIVE_PORTS.includes(Number(url.port))) throw new Error(`--fixture refuses port ${url.port}: it is the live app's`);
  return url.origin;
}

/** The real app page, and the same page opened in Arabic first, as the switch would leave it. */
async function mountArabicPreview(server: { info: { url: string } }) {
  const ui = await mountPreview(server, {
    entry: "/fe/desktop/src/main.tsx", route: "/__arabic-rtl.html", title: "Isolated Arabic RTL", logLevel: "warn",
    extraRoutes: [{ path: "/__arabic-rtl-ar.html", handler(_req, res) {
      res.setHeader("content-type", "text/html");
      res.end('<!doctype html><script>localStorage.setItem("omb-language", "ar"); location.replace("/__arabic-rtl.html");</script>');
    } }],
  });
  return { ui, urls: { previewUrl: ui.previewUrl, arabicUrl: new URL("/__arabic-rtl-ar.html", ui.previewUrl).href } };
}

/** Mount only, for the left-to-right diff: a base checkout's UI on this checkout's fixture. */
async function mountOnly(url: string) {
  const { bots } = await fixtureApi(url)("GET", "/api/bots?messages=0");
  if (![PROBE, RECEPTION].every((name) => bots.some((bot: { name: string }) => bot.name === name))) {
    throw new Error(`${url} is not a fixture this script printed: it has no ${PROBE} and ${RECEPTION}`);
  }
  const { ui, urls } = await mountArabicPreview({ info: { url } });
  try {
    console.log(JSON.stringify({ url, ...urls }));
    await parkUntilSignal();
  } finally {
    await ui.close();
  }
}

async function seededFixture() {
  // Each turn spawns a fresh CLI, so Probe's reply cursor lives in a file, in this
  // launcher's own scratch directory: the fixture home does not exist yet.
  const scratch = mkdtempSync(join(tmpdir(), "openmausbot-verify-arabic-rtl-"));
  const fixture = await launchVerificationServer({
    ...process.env,
    FAKE_CLAUDE_REPLIES: JSON.stringify([ARABIC_REPLY, ENGLISH_REPLY]),
    FAKE_CLAUDE_REPLY_STATE: join(scratch, "reply-cursor"),
  }).catch(async (error) => {
    await removeTempDir(scratch);
    throw error;
  });
  let ui: MountedPreview | undefined;
  try {
    const api = fixtureApi(fixture.info.url);
    const control = (args: string[]) => runControlOmb([...args, "--url", fixture.info.url]);
    const until = async (check: () => Promise<boolean>, what: string) => {
      const deadline = Date.now() + 30_000;
      while (!await check()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}; see ${fixture.info.logPath}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    };

    await control(["new-bot", "--name", PROBE]);
    await control(["new-bot", "--name", RECEPTION]);
    const { bots } = await api("GET", "/api/bots?messages=0");
    const probe = bots.find((bot: { name: string }) => bot.name === PROBE);
    const reception = bots.find((bot: { name: string }) => bot.name === RECEPTION);

    // The Arabic-named bot answers from a scripted plan, so its first command can wait on a person;
    // Probe keeps the scripted replies, with the fake engine's one tool call before each.
    const plan = join(fixture.info.dataDir, "reception-plan.json");
    writeFileSync(plan, JSON.stringify({ [reception.id]: { script: [
      { key: "approval", match: [APPROVAL_COMMAND], approve: { tool_name: "Bash", input: { command: APPROVAL_COMMAND } },
        reply: "تم تنفيذ الأمر.", replyIfDenied: "لم أنفذ الأمر." },
      { key: "any", repeat: true, match: [], reply: "أهلًا، كيف أساعدك اليوم؟" },
    ] } }));
    const wrapper = join(fixture.info.dataDir, "arabic-rtl-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'import { readFileSync } from "node:fs";',
      'const at = process.argv.indexOf("--mcp-config");',
      'const bot = at < 0 ? null : JSON.parse(readFileSync(process.argv[at + 1], "utf8")).mcpServers?.agents?.env?.OMB_BOT_ID;',
      `if (bot === ${JSON.stringify(reception.id)}) process.env.FAKE_CLAUDE_ROOM_PLAN = ${JSON.stringify(plan)};`,
      `await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "be/ai/server/testing/fake-claude-cli.ts")).href)});`,
    ].join("\n"), { mode: 0o700 });
    await api("PATCH", "/api/instances/claude", { cli: wrapper });
    await api("PATCH", `/api/bots/${reception.id}`, { approvalMode: "ask", applyToAllThreads: true });

    // An Arabic and an English folder, and an English-named bot with Arabic thread titles, so dir="auto" rows show.
    const folders = [
      (await api("POST", `/api/bots/${probe.id}/projects`, { name: "تقارير المرضى" })).project,
      (await api("POST", `/api/bots/${probe.id}/projects`, { name: "Reports" })).project,
    ];
    for (const [index, title] of THREAD_TITLES.entries()) {
      const folder = folders[index % 3];
      await api("POST", `/api/bots/${probe.id}/tasks`, { title, ...(folder ? { projectId: folder.id } : {}) });
    }

    await control(["send", "--bot", probe.id, "--text", "راجع مواعيد هذا الأسبوع وأخبرني بما يحتاج متابعة"]);
    await control(["wait", "--bot", probe.id, "--timeout", "30"]);
    await control(["send", "--bot", probe.id, "--text", "Now summarise that in English"]);
    await control(["wait", "--bot", probe.id, "--timeout", "30"]);

    const { task: approvalTask } = await api("POST", `/api/bots/${reception.id}/tasks`, { title: "موافقة على أمر" });
    await control(["send", "--bot", reception.id, "--task", approvalTask.threadId, "--text", `من فضلك نفّذ ${APPROVAL_COMMAND} ثم أخبرني`]);
    await until(async () => (await api("GET", "/api/inbox")).rows.some((row: { card?: { tool?: string } }) => row.card?.tool),
      "the approval in the inbox");

    await api("POST", "/api/routines", {
      name: "مراجعة البريد الصباحية", prompt: "لخّص بريد الاختبار. لا خدمات خارجية.", botId: probe.id,
      enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    });
    for (const bot of [probe, reception]) await api("PATCH", `/api/bots/${bot.id}`, { unread: true });

    const mounted = await mountArabicPreview(fixture);
    ui = mounted.ui;
    console.log(JSON.stringify({ ...fixture.info, ...mounted.urls }));
    await parkUntilSignal();
  } finally {
    await ui?.close();
    await fixture.close();
    await removeTempDir(scratch);
  }
}

async function main(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { fixture: { type: "string" } }, strict: true, allowPositionals: false });
  const refusal = portRangeRefusal(process.env.OMB_TEST_PORTS);
  if (refusal) throw new Error(refusal);
  if (values.fixture !== undefined) await mountOnly(fixtureServerUrl(values.fixture));
  else await seededFixture();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));

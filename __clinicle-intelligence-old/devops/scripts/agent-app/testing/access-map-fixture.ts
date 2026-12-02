// An isolated Team Cloud for the Access Map and the per-person orchestrators: the Owner (Olive), an Admin (Ada) and four
// Users (Dana, Rami, Lena, Omar), each paired with the Admin's signed claim, in disposable homes with the synthetic
// Claude CLI answering as the synthetic clinic's model (access-map-clinic.ts). seedClinic() gives it four document
// bots with Knowledge Base files and knowledge spaces, three groups and one orchestrator, through the platform's admin
// routes.
// Run: node --experimental-strip-types devops/scripts/agent-app/testing/access-map-fixture.ts [--ui ada,dana] [--no-seed]
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ACCESS_MAP_PATH, MY_ORCHESTRATOR_PATH } from "../../../../be/ai/shared/access-map.ts";
import { defaultCapabilityConfig, type AccessTeam, type BotCapabilityConfig, type KnowledgeSpace } from "../../../../be/ai/shared/agent-platform.ts";
import type { KnowledgeBaseView } from "../../../../be/ai/shared/knowledge-base.ts";
import {
  CLINIC_BOTS, CLINIC_GROUPS, CLINIC_ORCHESTRATOR, CLINIC_PEOPLE, CLINIC_TEAM, clinicUpload,
  type ClinicBotKey, type ClinicGroupKey, type ClinicPerson,
} from "./access-map-clinic.ts";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "./cloud-send-fixture.ts";
import { mountPreview, type MountedPreview } from "./preview-fixture.ts";

export const PLATFORM_PATH = "/api/agent-platform";
const MODEL = { instanceId: "claude", model: "claude-sonnet-5" };
const CLINIC_MODEL = pathToFileURL(fileURLToPath(new URL("./access-map-clinic.ts", import.meta.url))).href;

export type Answer = { status: number; body: any };
export type AsPerson = (who: ClinicPerson, method: string, path: string, body?: unknown) => Promise<Answer>;

export interface SeededClinic {
  bots: Record<ClinicBotKey, string>;
  orchestrator: string;
  groups: Record<ClinicGroupKey, string>;
  spaces: Record<ClinicBotKey, string>;
  documents: Record<ClinicBotKey, { id: string; name: string }[]>;
}

export interface AccessMapFixture {
  fx: CloudSendFixture;
  team: CloudTeamFixture;
  tokens: Record<ClinicPerson, string>;
  /** A request to the Team Cloud as one person, through the edge. */
  as: AsPerson;
  /** The same, refused statuses thrown with the server's answer. */
  ok(who: ClinicPerson, method: string, path: string, body?: unknown): Promise<any>;
  /** Headers every request to the Team Cloud carries, the person's bearer added. */
  headersFor(who: ClinicPerson): Record<string, string>;
  dataDir: string;
  close(): Promise<void>;
}

/** Each Knowledge Base, the space over it, the groups, and each bot's published configuration with its access, as
 * Ada. A group whose colour the server does not take yet is made with its name and members only. */
export async function seedClinic(as: AsPerson): Promise<SeededClinic> {
  const accepted = (answer: Answer, method: string, path: string) => {
    if (answer.status >= 400) throw new Error(`${method} ${path} as ada: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const ok = async (method: string, path: string, body?: unknown) => accepted(await as("ada", method, path, body), method, path);
  const createBot = async (name: string, description: string) => ((await ok("POST", "/api/bots", { name, description, modelSelection: MODEL })).bot as { id: string }).id;
  const publish = async (botId: string, config: BotCapabilityConfig) => {
    await ok("PUT", `${PLATFORM_PATH}/bots/${botId}/draft`, { config, note: "Seeded by the Access Map fixture" });
    await ok("POST", `${PLATFORM_PATH}/bots/${botId}/publish`, {});
  };

  const bots = {} as SeededClinic["bots"];
  const spaces = {} as SeededClinic["spaces"];
  const documents = {} as SeededClinic["documents"];
  for (const key of Object.keys(CLINIC_BOTS) as ClinicBotKey[]) {
    const bot = CLINIC_BOTS[key];
    bots[key] = await createBot(bot.name, bot.description);
    let view: KnowledgeBaseView | null = null;
    // V2's Knowledge Base takes its own upload shape and V2 has no governed knowledge spaces (the platform answers 501), so
    // there the clinic is seeded with its bots, groups and grants only: every access rule still runs, documents do not.
    for (const document of bot.documents) {
      const uploaded = await as("ada", "POST", `/api/bots/${bots[key]}/knowledge`, clinicUpload(document));
      if (uploaded.status < 300) view = uploaded.body as KnowledgeBaseView;
    }
    documents[key] = (view?.documents ?? []).map(({ id, name }) => ({ id, name }));
    const made = await as("ada", "POST", `${PLATFORM_PATH}/knowledge-spaces`, {
      name: `${bot.name} library`, description: bot.description, classification: "internal",
      sources: [{ libraryBotId: bots[key], documentIds: [] }], audience: { everyone: true, teams: [], people: [] },
    });
    if (made.status !== 501) spaces[key] = (accepted(made, "POST", `${PLATFORM_PATH}/knowledge-spaces`) as KnowledgeSpace).id;
  }

  const groups = {} as SeededClinic["groups"];
  for (const key of Object.keys(CLINIC_GROUPS) as ClinicGroupKey[]) {
    const { name, color, description, members } = CLINIC_GROUPS[key];
    const emails = members.map((who) => CLINIC_PEOPLE[who].email);
    let made = await as("ada", "POST", `${PLATFORM_PATH}/teams`, { name, members: emails, color, description });
    if (made.status === 400) made = await as("ada", "POST", `${PLATFORM_PATH}/teams`, { name, members: emails });
    groups[key] = (accepted(made, "POST", `${PLATFORM_PATH}/teams`) as AccessTeam).id;
  }

  for (const key of Object.keys(CLINIC_BOTS) as ClinicBotKey[]) {
    const config = defaultCapabilityConfig("document");
    if (spaces[key]) config.capabilities.rag.knowledgeSpaceIds = [spaces[key]];
    else config.capabilities.rag.enabled = false;
    config.access = { everyone: false, teams: (Object.keys(CLINIC_GROUPS) as ClinicGroupKey[]).filter((group) => CLINIC_GROUPS[group].bots.includes(key)).map((group) => groups[group]), people: [] };
    await publish(bots[key], config);
  }

  const orchestrator = await createBot(CLINIC_ORCHESTRATOR.name, CLINIC_ORCHESTRATOR.description);
  const config = defaultCapabilityConfig("orchestrator");
  config.access = { everyone: false, teams: Object.values(groups), people: [] };
  await publish(orchestrator, config);
  return { bots, orchestrator, groups, spaces, documents };
}

/** The Team Cloud with every person paired; not seeded. */
export async function launchAccessMapFixture(platformOwner?: ClinicPerson): Promise<AccessMapFixture> {
  const fx = await launchCloudSendFixture({
    onePasswordToken: `ops_fake-access-map-${randomBytes(8).toString("hex")}`,
    team: { ...CLINIC_TEAM,
      ...(platformOwner ? { env: { OMB_AGENT_PLATFORM_OWNER_EMAIL: CLINIC_PEOPLE[platformOwner].email } } : {}),
      engine: `const { installClinicModel } = await import(${JSON.stringify(CLINIC_MODEL)});\nawait installClinicModel();` },
  });
  try {
    const team = fx.team!;
    const tokens = {} as Record<ClinicPerson, string>;
    for (const who of Object.keys(CLINIC_PEOPLE) as ClinicPerson[]) {
      const paired = await team.pair(CLINIC_PEOPLE[who]);
      if (!paired.token) throw new Error(`could not pair ${who}: ${paired.status} ${JSON.stringify(paired.body)}`);
      tokens[who] = paired.token;
    }
    const as: AsPerson = (who, method, path, body) => team.as(tokens[who], method, path, body);
    return {
      fx, team, tokens, as,
      async ok(who, method, path, body) {
        const answer = await as(who, method, path, body);
        if (answer.status >= 400) throw new Error(`${method} ${path} as ${who}: ${answer.status} ${JSON.stringify(answer.body)}`);
        return answer.body;
      },
      headersFor: (who) => ({ ...fx.edge, authorization: `Bearer ${tokens[who]}` }),
      dataDir: join(team.home, ".openmausbot"),
      close: () => fx.close(),
    };
  } catch (error) {
    await fx.close();
    throw error;
  }
}

async function main() {
  const uiAt = process.argv.indexOf("--ui");
  const ui = uiAt === -1 ? [] : (process.argv[uiAt + 1] ?? "").split(",").filter(Boolean) as ClinicPerson[];
  const unknown = ui.filter((who) => !(who in CLINIC_PEOPLE));
  if (unknown.length) throw new Error(`--ui takes people of the fixture (${Object.keys(CLINIC_PEOPLE).join(", ")}), not ${unknown.join(", ")}`);
  const logFile = join(tmpdir(), `omb-access-map-${Date.now()}.log`);
  writeFileSync(logFile, "");
  const fixture = await launchAccessMapFixture();
  const { fx, team } = fixture;
  let written = 0;
  const flush = () => {
    const logs = fx.logs();
    if (logs.length > written) writeFileSync(logFile, logs.slice(written), { flag: "a" });
    written = logs.length;
  };
  const flushing = setInterval(flush, 500);
  const previews: MountedPreview[] = [];
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    for (const preview of previews) await preview.close();
    clearInterval(flushing);
    flush();
    await fixture.close();
    console.log(`Stopped. Removed ${fx.root}; the log stays at ${logFile}.`);
    process.exit(0);
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());

  let seeded: SeededClinic | null = null;
  try {
    if (!process.argv.includes("--no-seed")) seeded = await seedClinic(fixture.as);
    for (const who of ui) {
      previews.push(await mountPreview({ info: { url: team.base } }, { entry: "/devops/scripts/agent-app/testing/team-access-preview.tsx", route: "/__team-access.html",
        title: `Access Map fixture as ${who}`, logLevel: "warn", proxyHeaders: fixture.headersFor(who) }));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    await stop();
  }
  const port = (url: string) => new URL(url).port;
  const curl = (who: ClinicPerson, path: string) => `curl -s ${Object.entries(fixture.headersFor(who)).map(([name, value]) => `-H '${name}: ${value}'`).join(" ")} ${team.base}${path}`;
  console.log([
    "Access Map fixture: an isolated Team Cloud, a synthetic clinic and the synthetic Claude CLI. Nothing here touches your app or data.",
    "",
    `Team Cloud     ${team.base}  (port ${port(team.base)}, webhook ${Number(port(team.base)) + 1})  data ${fixture.dataDir}`,
    `My Cloud       ${fx.cloudBase}  (port ${port(fx.cloudBase)})  data ${join(fx.root, "cloud", ".openmausbot")}`,
    `This computer  ${fx.desktopBase}  (port ${port(fx.desktopBase)})  data ${fx.desktopDataDir}`,
    `Temporary root ${fx.root}`,
    `Server log     ${logFile}`,
    `Edge headers   ${JSON.stringify(fx.edge)} (every request to the Team Cloud carries them)`,
    "",
    "People (disposable bearers, valid for this run only):",
    ...(Object.keys(CLINIC_PEOPLE) as ClinicPerson[]).map((who) => `  ${who.padEnd(5)} ${CLINIC_PEOPLE[who].role.padEnd(6)} ${CLINIC_PEOPLE[who].email.padEnd(18)} ${fixture.tokens[who]}`),
    ...(seeded ? [
      "",
      "Bots:",
      ...(Object.keys(CLINIC_BOTS) as ClinicBotKey[]).map((key) => `  ${CLINIC_BOTS[key].name.padEnd(20)} ${seeded.bots[key]}  space ${seeded.spaces[key]}  ${seeded.documents[key].map(({ name }) => name).join(", ")}`),
      `  ${CLINIC_ORCHESTRATOR.name.padEnd(20)} ${seeded.orchestrator}  delegation.scope accessible`,
      "Groups:",
      ...(Object.keys(CLINIC_GROUPS) as ClinicGroupKey[]).map((key) => `  ${CLINIC_GROUPS[key].name.padEnd(10)} ${seeded.groups[key]}  members ${CLINIC_GROUPS[key].members.join(", ")}; bots ${CLINIC_GROUPS[key].bots.map((bot) => CLINIC_BOTS[bot].name).join(", ")}`),
    ] : ["", "Not seeded (--no-seed): call seedClinic() from access-map-fixture.ts."]),
    ...(previews.length ? ["", "The whole app, every request sent as that person:", ...previews.map((preview, index) => `  ${ui[index]!.padEnd(5)} ${preview.previewUrl}?mode=advanced`)] : []),
    "",
    "The seeded groups and bots, as Ada:",
    `  ${curl("ada", `${PLATFORM_PATH}/teams`)}`,
    `  ${curl("ada", `${PLATFORM_PATH}/overview`)}`,
    "The map as Ada and Dana's orchestrator, once the Access Map routes are wired:",
    `  ${curl("ada", ACCESS_MAP_PATH)}`,
    `  ${curl("dana", MY_ORCHESTRATOR_PATH)}`,
    "",
    `Ctrl-C stops the three servers${previews.length ? " and the previews" : ""} and removes ${fx.root}.`,
  ].join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

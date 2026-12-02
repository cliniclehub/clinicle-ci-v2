// Frozen at roles/phase0-base (8fa95ecf74185d8f4d3d0dab853ab200dd98a31e): the route rules of server/request-auth.ts
// (SERVICE_ALLOW, CLIENT_ALLOW, requiredScope) and server/routes/platform.ts (PLATFORM_ALLOW), copied unchanged, and the
// gate's decision for one actor of the grid (legacyGate). The oracle of the equivalence proof (SPEC §D-3.3): it never
// changes after the step-0 commit; oracle.test.ts proved it equal to the live code there.
import type { GridActor, GridContext } from "./actors.ts";
import type { Scope } from "../../sessions.ts";
import { userError, type UserErrorKey } from "../../user-errors.ts";

const LOOPBACK_SCOPES: readonly Scope[] = ["admin", "client"];
const SERVICE_SCOPES: readonly Scope[] = ["client"];

/** What a `service`-trust loopback caller may reach: health and identity, the cloud Slack worker's routes (it
 * shares the workspace's network namespace), and the turn-scoped capability routes, whose bearer the handler checks.
 *
 * Open risk: a bot's shell is a loopback caller too, so it can do everything the Slack worker does: post into any
 * bot's thread through the guarded route, including an existing Full-access thread, open new Full-access threads
 * while the operator's shared Full access is on, stop a request and decline a card. Planned fix: a relay token only
 * the Slack worker holds, so these routes stop answering session-less loopback. */
export const SERVICE_ALLOW: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["GET"], path: /^\/api\/health$/ },
  { methods: ["GET"], path: /^\/api\/health\/engines$/ }, // a count: deploy/update.sh checks the server can still start a bot
  { methods: ["GET"], path: /^\/api\/auth\/session$/ },
  { methods: ["GET"], path: /^\/api\/edition$/ },
  { methods: ["GET"], path: /^\/api\/brand$/ },
  { methods: ["GET"], path: /^\/api\/seats$/ }, // a number: the Clinicle Intelligence connector on the same server reads it
  { methods: ["GET"], path: /^\/api\/bots$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { methods: ["GET"], path: /^\/api\/attachments\/[\w.-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/guarded$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+\/interrupt$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/ }, // decline only: see the handler
  { methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], path: /^\/api\/internal\// }, // capability bearer checked in the handler
  { methods: ["POST"], path: /^\/api\/testing\/internal-capability$/ }, // exists only with its private key
];

export function serviceAllowed(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return SERVICE_ALLOW.some((rule) => rule.methods.includes(upper) && rule.path.test(path));
}

/** The SERVICE_ALLOW rules that start or change a conversation. They exist for the hosted Slack worker, which a
 * self-hosted clinic does not run; there a bot's shell could start another bot's turn nobody sees or approves (K5). */
const SERVICE_CONVERSATION_CHANGES: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/guarded$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/requests\/[\w-]+\/interrupt$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/ },
];

const CLI_OWNER_ROUTE = /^\/api\/auth\/pairing$/;

export type ScopeFeatures = { sharedComputers?: boolean; pythonApp?: boolean };

/** What a `client` session may do. Default deny: a new route is admin-only until listed here. */
export const CLIENT_ALLOW: ReadonlyArray<{ methods: readonly string[]; path: RegExp; feature?: keyof ScopeFeatures }> = [
  { methods: ["GET"], path: /^\/api\/auth\/session$/ },
  { methods: ["GET"], path: /^\/api\/notifications$/ },
  { methods: ["POST"], path: /^\/api\/notifications\/read-all$/ },
  { methods: ["POST"], path: /^\/api\/notifications\/[\w-]+\/read$/ },
  // the update check only reads a version
  { methods: ["GET"], path: /^\/api\/updates\/check$/ },
  { methods: ["POST"], path: /^\/api\/auth\/stream-ticket$/ },
  { methods: ["POST"], path: /^\/api\/auth\/logout$/ },
  // A Team Cloud member's own phone: the code carries their address and role, never more (routes/team-phone.ts).
  { methods: ["POST"], path: /^\/api\/team\/phone-pairing$/ },
  // The phones those codes opened: a member lists and removes their own only (routes/team-phone.ts visiblePhones).
  { methods: ["GET"], path: /^\/api\/team\/phones$/ },
  { methods: ["DELETE"], path: /^\/api\/team\/phones\/[\w-]+$/ },
  // Own desktop connector, bound to a private secret; listed only while features.sharedComputers is on.
  { methods: ["POST"], path: /^\/api\/shared-computers\/(?:connect|[\w-]+\/(?:poll|lease|result|disconnect))$/, feature: "sharedComputers" },
  { methods: ["GET"], path: /^\/api\/shared-computers$/, feature: "sharedComputers" },
  // The same desktop's device link: a WebSocket bound to that secret too.
  { methods: ["GET"], path: /^\/api\/shared-computers\/[\w-]+\/link$/, feature: "sharedComputers" },
  // This phone's own apps, keyed by its session (routes/phones.ts): register, poll, lease, answer.
  { methods: ["GET", "PUT", "DELETE"], path: /^\/api\/phones\/self$/ },
  { methods: ["GET"], path: /^\/api\/phones\/self\/jobs$/ },
  { methods: ["POST"], path: /^\/api\/phones\/self\/jobs\/[\w-]+\/(?:lease|result)$/ },
  { methods: ["GET"], path: /^\/api\/health$/ },
  { methods: ["GET"], path: /^\/api\/edition$/ },
  { methods: ["GET"], path: /^\/api\/brand$/ },
  { methods: ["GET"], path: /^\/api\/events$/ },
  // reads that carry no secrets
  { methods: ["GET"], path: /^\/api\/bots$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+$/ },
  { methods: ["GET"], path: /^\/api\/team-map$/ },
  // a link into the organisation's Admin: identifiers only, and Admin authorizes its own visitor
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/slack-management$/ },
  { methods: ["GET"], path: /^\/api\/search$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/tool$/ },
  // an app row's document is transcript data, read under the transcript's rules
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/app(?:\/download)?$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/export$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/evidence(?:\.tar|\/[A-Za-z0-9-]{8,64}\/step-\d{6,12}\.jpg)?$/ },
  { methods: ["GET", "POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file$/ },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/job$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages$/ },
  // Only says whether a line is a stop, so the Team map knows where an @everyone line goes (routes/stop-line.ts).
  { methods: ["POST"], path: /^\/api\/stop-line$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  { methods: ["POST", "DELETE"], path: /^\/api\/bots\/[\w-]+\/setup-request$/ }, // Set me up: what a typed /setup could do
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/active-branch$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/compact$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/start-fresh$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/helper-followup$/ }, // Clinicle Intelligence's own person only: see mayFollowUp
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/interrupt$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/read$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+\/steer$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/forks$/ },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/title$/ },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/profile$/ },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+$/ }, // display fields only: see clientBotPatchViolation
  // A Team Cloud member makes a bot of their own and deletes it while nobody else can use it: the handlers refuse every
  // other session without the admin scope, and a member's bot takes only what memberBotCreateViolation allows.
  { methods: ["POST"], path: /^\/api\/bots$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+$/ },
  { methods: ["PUT"], path: /^\/api\/bots\/order$/ }, // the fleet's display order; the handler accepts only bots the caller sees
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/respond$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/undo$/ }, // whoever may answer the card: see the handler
  { methods: ["GET"], path: /^\/api\/bursts\/[\w-]+$/ }, // whoever sees the chat: see the handler
  { methods: ["POST"], path: /^\/api\/bursts\/[\w-]+\/(?:run|cancel|retry|edit)$/ }, // whoever may answer the card: see the handler
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/cards\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/(?:resume|dismiss)$/ },
  // A secret only the conversation's own person may type in: kept behind the card, never in Settings (routes/secret-cards.ts).
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/save$/ },
  // Save a login: the password goes to the encrypted store, and no client route reads one back.
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/sign-in-cards\/[\w-]+\/(?:done|cancel|save-login)$/ },
  // Where a login saved from the card would fill: the host of the bot's open page, which its live view shows anyway.
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/sign-in-cards\/[\w-]+\/save-login$/ },
  // A member reaches only the bots shown to them.
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/browser\/live$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/browser\/action$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/browser\/(?:stream|download\/[\w-]+)$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/browser\/upload$/ },
  // A bot's Data, read-only as a phone shows it: the sheet and tables, a page of a table or card (a catalog lookup, never
  // SQL), a chart card's picture. Running, changing and exporting stay an admin's (data/routes.ts).
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/data$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/data\/page$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/data\/cards\/c_\d+\/image$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/status$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/(?:resume|dismiss)$/ },
  // A member signs in to their own MCP server from its card; the handler keeps an app's card and a shared server's an admin's.
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/authorize$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/always-allow$/ }, // must match a pending card
  // an app reaches only its own MCP server, under the bot's rules; its context is bounded text
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/apps\/[\w-]+\/(?:rpc|context)$/ },
  { methods: ["POST"], path: /^\/api\/groups$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/messages$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/interrupt$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/members\/[\w-]+\/compact$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/read$/ },
  { methods: ["DELETE"], path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+\/steer$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/tasks$/ },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+\/forks$/ },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/ },
  { methods: ["PATCH"], path: /^\/api\/groups\/[\w-]+$/ }, // display fields only: see clientGroupPatchViolation
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/ },
  { methods: ["POST"], path: /^\/api\/attachments$/ },
  { methods: ["GET"], path: /^\/api\/attachments\/[\w.-]+$/ },
  { methods: ["DELETE"], path: /^\/api\/attachments\/[\w.-]+$/ }, // only the uploader's, only while nothing uses it
  { methods: ["POST"], path: /^\/api\/files$/ },
  // voice: labels and audio, never the key
  { methods: ["GET"], path: /^\/api\/tts\/voices$/ },
  { methods: ["POST"], path: /^\/api\/tts\/prepare$/ },
  { methods: ["POST"], path: /^\/api\/tts\/speak$/ },
  { methods: ["POST"], path: /^\/api\/speech\/transcribe$/ }, // the admin's Test of the service is not here
  // routines: the input carries no cwd or permission field
  { methods: ["GET"], path: /^\/api\/routines$/ },
  { methods: ["POST"], path: /^\/api\/routines$/ },
  { methods: ["PATCH", "DELETE"], path: /^\/api\/routines\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/routines\/[\w-]+\/run$/ },
  { methods: ["POST"], path: /^\/api\/routine-runs\/[\w-]+\/(?:cancel|seen)$/ },
  { methods: ["POST"], path: /^\/api\/routine-runs\/seen-all$/ },
  // webhook list is secret-free; creating or rotating one is not
  { methods: ["GET"], path: /^\/api\/webhooks$/ },
  // app-event automations: the list carries no credential; creating or changing one is the owner's
  { methods: ["GET"], path: /^\/api\/app-triggers$/ },
  // counts and lines from the threads this viewer can see; engine and app fixes only for an admin
  { methods: ["GET"], path: /^\/api\/today$/ },
  // configured-or-not booleans; the handler strips the few identifying fields for clients
  { methods: ["GET"], path: /^\/api\/config$/ },
  // a person's own "About you" on a Team Cloud
  { methods: ["GET", "PUT"], path: /^\/api\/me$/ },
  // whether the person saw their own welcome to the team, and its steps they finished (team-welcome.ts)
  { methods: ["PUT"], path: /^\/api\/me\/welcome$/ },
  // their own "Email me when I'm away" switch on a Team Cloud
  { methods: ["GET", "PUT"], path: /^\/api\/me\/away-emails$/ },
  // what a bot remembers about the signed-in person on a Team Cloud: their own layer only (routes/bot-memory.ts ownLayer)
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/memory\/mine$/ },
  { methods: ["GET", "PUT", "DELETE"], path: /^\/api\/bots\/[\w-]+\/memory\/mine\/file$/ },
  // a Team Cloud member sharing their own private conversation, and saving a line to a bot's team memory: the handler
  // lets only the conversation's person share it and only its author or an admin remove a line (routes/conversation-share.ts)
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/share$/ },
  // a clinic server's person sharing a conversation they started with named colleagues: the handler lets only its starter
  // change who it is shared with (routes/clinic-conversation-people.ts)
  { methods: ["GET", "PUT"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/people$/ },
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/memory\/team$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/memory\/team\/[\w-]+$/ },
  // a Team Cloud's member moving a bot of their own in: it answers with a sign-in for that one bot
  { methods: ["POST"], path: /^\/api\/team-move-in$/ },
  // a Team Cloud member's own connections: only the session's own person, never a value back
  { methods: ["GET"], path: /^\/api\/team\/my-connections$/ },
  { methods: ["POST"], path: /^\/api\/team\/my-connections\/(?:apps\/[\w-]{1,64}\/connect|mcp\/[a-z][a-z0-9_-]{0,31}\/sign-in)$/ },
  { methods: ["PUT"], path: /^\/api\/team\/my-connections\/mcp\/[a-z][a-z0-9_-]{0,31}\/key$/ },
  { methods: ["DELETE"], path: /^\/api\/team\/my-connections\/(?:apps\/[\w-]{1,64}|mcp\/[a-z][a-z0-9_-]{0,31})$/ },
  // a Team Cloud member's own saved secrets, by name only: the handler lists and deletes the session's own alone (routes/vault.ts)
  { methods: ["GET"], path: /^\/api\/vault$/ },
  { methods: ["DELETE"], path: /^\/api\/vault\/secrets\/[\w-]{1,128}$/ },
  // the person opened the app: their own brief on a Team Cloud, nothing recorded for anyone else
  { methods: ["POST"], path: /^\/api\/presence\/active$/ },
  // which shared conversation a team member's window shows: the handler keeps only one they and others may read
  { methods: ["POST"], path: /^\/api\/presence\/here$/ },
  // what a bot asks of this person: their own questions and approvals only
  { methods: ["GET"], path: /^\/api\/needs-you$/ },
  // a person's own inbox: its lines, how many wait, and one of them read or done; the handler serves the session's own alone
  { methods: ["GET"], path: /^\/api\/inbox(?:\/count)?$/ },
  { methods: ["POST"], path: /^\/api\/inbox\/[\w-]+\/(?:read|done)$/ },
  // who a Team Cloud bot can report to, and handing over a bot the member owns: the handler checks who may
  { methods: ["GET"], path: /^\/api\/team\/people$/ },
  // a department's people: the handler shows a manager only the departments they manage, and lets them change only who is
  // in one; its managers and access stay an admin's (routes/team-roles.ts)
  { methods: ["GET"], path: /^\/api\/teams\/people$/ },
  { methods: ["PUT", "PATCH"], path: /^\/api\/teams\/[^/]{1,400}\/people$/ },
  // the workspace's banner picture: everyone signed in here sees it; changing it (PUT, DELETE) is an admin's
  { methods: ["GET"], path: /^\/api\/workspace\/banner$/ },
  // the project's announcement cards, the same public file for everyone (routes/announcements.ts)
  { methods: ["GET"], path: /^\/api\/announcements$/ },
  // a teammate's picture: the handler serves it to the team's own members only
  { methods: ["GET"], path: /^\/api\/team\/people\/p_[\w-]{22}\/picture$/ },
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/reports-to$/ },
  // a Team Cloud bot's sharing: the handler lets only someone who can edit the bot change it
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/access$/ },
  // a bot's Knowledge Base: the handler weighs who may read, ask, add, edit, remove and switch it
  { methods: ["GET", "POST", "PATCH", "DELETE"], path: /^\/api\/bots\/[\w-]+\/knowledge(?:\/(?:ask|damaged|[a-f\d]{64}))?$/ },
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/knowledge\/enabled$/ },
  // uploading a PDF (the handler needs the right to edit), and opening a source's original PDF (the right to ask)
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/knowledge\/pdf$/ },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/knowledge\/[a-f\d]{64}\/original$/ },
  // the Knowledge Bases overview: the handler lists only agents whose Knowledge Base this person looks after
  { methods: ["GET"], path: /^\/api\/knowledge-bases$/ },
  // V1's governed agent platform (be/ai/server/routes/agent-platform.ts, group-managers.ts):
  // a person's own governed memory, actions, runs and access; the handler acts only for the session's own principal
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/(?:memory|actions|runs|follow-ups|access\/[\w-]+)$/ },
  { methods: ["DELETE"], path: /^\/api\/agent-platform\/me\/memory\/[\w-]+$/ },
  // the session's own orchestrator and the bots it routes to; the handler resolves only the session's own principal
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/orchestrator$/ },
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/managed-groups$/ },
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/sql-agents$/ },
  { methods: ["PUT"], path: /^\/api\/agent-platform\/me\/managed-groups\/[\w-]{1,128}\/members$/ },
  // the requester (or an administrator) decides an action; the handler checks which
  { methods: ["POST"], path: /^\/api\/agent-platform\/actions\/[\w-]+\/(?:approve|reject)$/ },
  // a data question to a bot the person may use; the handler answers only from the person's own grants
  { methods: ["POST"], path: /^\/api\/agent-platform\/analytics\/ask$/ },
  // the governed semantic layer (routes/agent-platform-semantic.ts): the handler acts as the session's own principal and the
  // layer checks that person's right to explain or approve on every call; a member with neither reads the approved
  // glossary, resolves a word against what they are granted, rates their own answers and resumes their own questions
  { methods: ["GET"], path: /^\/api\/agent-platform\/semantic\/(?:overview|glossary|onboarding|proposals|clarifications|definitions|examples|index)$/ },
  { methods: ["GET"], path: /^\/api\/agent-platform\/semantic\/(?:onboarding|clarifications|definitions|runs)\/[\w-]{1,128}$/ },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/(?:resolve|feedback|definitions|documents)$/ },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/clarifications\/[\w-]{1,128}\/(?:answer|approve|reject|resolve-conflict|cancel)$/ },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/definitions\/[\w-]{1,128}\/(?:approve|reject|submit|deprecate|revalidate)$/ },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/(?:onboarding\/[\w-]{1,128}\/advance|examples\/[\w-]{1,128}\/review|runs\/[\w-]{1,128}\/resume)$/ },
  // a bot's API: anyone who sees the bot reads whether it is on; the handler lets only someone who can edit the bot change it
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/bot-api$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/bot-api\/new-key$/ },
  // asking to chat with a team bot one can view: the handler puts a card in the inbox of whoever can let them in
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/access-request$/ },
  // what the viewer's own bots put online, from conversations they can read; the handler deletes only what is theirs
  { methods: ["GET"], path: /^\/api\/published-apps(?:\/framing)?$/ },
  { methods: ["POST"], path: /^\/api\/published-apps\/delete$/ },
  // a clinic's people: the handler weighs the owner, admins, heads and staff (routes/people.ts, people-rules.ts)
  { methods: ["GET", "POST"], path: /^\/api\/people$/ },
  { methods: ["PATCH"], path: /^\/api\/people\/u_[\w-]{16}$/ },
  { methods: ["POST"], path: /^\/api\/people\/(?:owner|u_[\w-]{16}\/password-reset)$/ },
  // a person's own password: the handler checks the current one
  { methods: ["POST"], path: /^\/api\/me\/password$/ },
  // Clinicle support's routes: the handler answers only a platform session (routes/platform.ts)
  { methods: ["GET"], path: /^\/api\/platform\/(?:overview|audit)$/ },
  { methods: ["POST"], path: /^\/api\/platform\/(?:owner|people\/u_[\w-]{16}\/password-reset)$/ },
  // A Python feature's own rows, keyed on the signed person (python-app/groups.ts featureGroup); one line per feature.
  { methods: ["GET", "POST", "DELETE"], path: /^\/api\/features\/notes(?:\/[\w-]{1,64})?$/, feature: "pythonApp" },
];

export function requiredScope(method: string, path: string, features: ScopeFeatures = {}): Scope {
  const upper = method.toUpperCase();
  for (const rule of CLIENT_ALLOW) {
    if (rule.feature && features[rule.feature] !== true) continue;
    if (rule.path.test(path) && rule.methods.includes(upper)) return "client";
  }
  return "admin";
}

/** Everything a platform admin's session may reach; anything else is refused before any handler runs. */
export const PLATFORM_ALLOW: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["GET"], path: /^\/api\/auth\/session$/ },
  { methods: ["POST"], path: /^\/api\/auth\/logout$/ },
  { methods: ["GET"], path: /^\/api\/health$/ },
  { methods: ["GET"], path: /^\/api\/edition$/ },
  { methods: ["GET"], path: /^\/api\/brand$/ },
  { methods: ["POST"], path: /^\/api\/me\/password$/ },
  { methods: ["GET"], path: /^\/api\/platform\/(?:overview|audit)$/ },
  { methods: ["POST"], path: /^\/api\/platform\/owner$/ },
  { methods: ["POST"], path: /^\/api\/platform\/people\/u_[\w-]{16}\/password-reset$/ },
];

export function platformAllowed(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  return PLATFORM_ALLOW.some((rule) => rule.methods.includes(upper) && rule.path.test(path));
}

/** What request-auth.ts resolveRequestAuth answers: the scopes handlers read, or the refusal with its body. */
export type LegacyDecision =
  | { allow: true; scopes: readonly Scope[] }
  | { allow: false; status: 403; error: string; errorKey?: UserErrorKey; code?: "service_refused" };

/** resolveRequestAuth for `actor` over a bearer session or plain loopback, as index.ts wires it: `restricted` is people-host's
 * platformRefusal (no Team Cloud), and `scopeRefusal` keeps the bare refusal (index.ts's liveScopeRefusal rewords the one
 * POST /api/live/session refusal by the live provider configured). */
export function legacyGate(actor: GridActor, method: string, path: string, context: GridContext): LegacyDecision {
  const upper = method.toUpperCase();
  const deny = (error: string): LegacyDecision => ({ allow: false, status: 403, error });
  if (actor.credential === "loopback") return { allow: true, scopes: LOOPBACK_SCOPES };
  if (actor.credential === "service" || actor.credential === "cli") {
    if (actor.credential === "cli" && CLI_OWNER_ROUTE.test(path) && ["GET", "POST"].includes(upper)) return { allow: true, scopes: LOOPBACK_SCOPES };
    if (!serviceAllowed(method, path)) {
      return deny("forbidden: on this shared server a local request without a session may only use the service routes; sign in to change settings, people or access");
    }
    if (context.clinicShared && SERVICE_CONVERSATION_CHANGES.some((rule) => rule.methods.includes(upper) && rule.path.test(path))) {
      return { allow: false, status: 403, ...userError("serverError.clinic.localProgram"), code: "service_refused" };
    }
    return { allow: true, scopes: SERVICE_SCOPES };
  }
  // A platform admin's session reaches PLATFORM_ALLOW only; a person session whose row is gone, nothing.
  if (actor.credential === "person" && (!actor.person || actor.person.appRole === "platform") && !(actor.person && platformAllowed(method, path))) {
    return deny(userError("serverError.platform.noContent").error);
  }
  const needed = requiredScope(method, path, context.features);
  if (!actor.scopes.includes(needed)) return deny(`forbidden: this session lacks the ${needed} scope`);
  return { allow: true, scopes: actor.scopes };
}

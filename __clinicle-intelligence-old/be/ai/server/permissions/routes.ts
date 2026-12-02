// What each API route needs (docs/features/roles-and-access/SPEC.md §B-3.6), in one ordered list: the gate reads it for a
// clinic person session (gate.ts), and request-auth.ts's CLIENT_ALLOW is its client rows, so every other credential and
// the admin audit keep today's classification from the same rows (§D-3.1 R6, R7). A route no entry declares falls to
// DEFAULT_ROUTE_PERMISSION, today's admin default; in a test server that throws instead (S-8, host/people-host.ts).
import type { ScopeFeatures } from "../request-auth.ts";
import type { PermissionKey } from "./catalog.ts";
import type { DelegableKey } from "./delegations.ts";

export interface RouteAccess {
  methods: readonly string[];
  path: RegExp;
  /** Reachable with the client scope: today's CLIENT_ALLOW row, unchanged. */
  client?: true;
  feature?: keyof ScopeFeatures;
  /** What a person must hold to reach the route: a key, or "self" (every signed-in person). A route without `client`
   * needs it at scope `all`. */
  need: PermissionKey | "self";
  /** Holding this at scope `all` runs the request with the admin scope. Absent on a client route: the session's own. */
  full?: PermissionKey;
  /** S-4: serves conversation content. Never has `full`. */
  content?: true;
  /** A person also reaches this client route, with their own scopes, while a hand-over of this key is in effect for them
   * (SPEC-P6 D §3.5, access-host.ts delegatedTo); the handler asks it again for the item. */
  delegated?: DelegableKey;
  /** /api/internal/* only: what the person a turn acts for must hold; null with `why` when none applies. */
  tool?: PermissionKey | null;
  why?: string;
}

const ANY = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const WRITE = ["POST", "PUT", "PATCH", "DELETE"] as const;
type SettingsArea = "settings-ai" | "settings-bots" | "settings-desktops" | "settings-connections" | "settings-server" | "settings-data";

/** A settings family: reading it is the area's view, changing it its edit. */
const settings = (area: SettingsArea, path: RegExp): RouteAccess[] =>
  [{ methods: ["GET"], path, need: `${area}.view` as const }, { methods: WRITE, path, need: `${area}.edit` as const }];
/** A turn's call, by any method: what the person it acts for must hold, or null and why. */
const turn = (tool: PermissionKey | null, path: RegExp, why?: string): RouteAccess =>
  ({ methods: [...ANY, "HEAD", "OPTIONS"], path, need: "system.unlisted", tool, ...(why ? { why } : {}) });

const BOT_SETUP = /^\/api\/bots(?:$|\/[\w-]+\/?$|\/[\w-]+\/(?:active-branch|always-allow|avatar|cards|command-allowlist|compact|computer|connector-cards|helper-followup|history|interrupt|local-computer|mcp-servers|memory|messages|model|overview|profile|projects|queue|read|requests|respond|saved-steps|secret-cards|skill-template|skills|skills-library|slack-management|soul|start-fresh|system-prompt|tasks|threads|tool-budget)(?:\/|$))/;
const ROOMS = /^\/api\/groups(?:$|\/[\w-]+(?:\/?$|\/(?:setup|interrupt|members|messages|queue|read|tasks)(?:\/|$)))/;
const ROUTINES = /^\/api\/(?:routines(?:$|\/[\w-]+(?:\/?$|\/run$))|routine-runs\/[\w-]+(?:\/?$|\/(?:cancel|seen)$))/;
const DEVICES = /^\/api\/(?:auth\/(?:pairing(?:\/[\w-]+)?|sessions(?:\/[\w-]+)?)|companion\/endpoints)$/;
/** The person's own routes' other methods, which their handlers refuse; sign-in and pairing, answered before the gate;
 * Team Cloud's, Clinicle support's and a switched-off Python feature's, never served to a clinic person; test-only ones. */
const UNSERVED = /^\/api\/(?:inbox(?:\/count|\/[\w-]+\/(?:read|done))?|me(?:\/(?:password|welcome))?|needs-you|today|events|health(?:\/hosted)?|notifications\/(?:read-all|[\w-]+\/read)|phones\/self(?:\/jobs(?:\/[\w-]+\/(?:lease|result))?)?|vault|people(?:\/owner)?|attachments\/[\w.-]+|bursts\/[\w-]+(?:\/(?:run|cancel|retry|edit))?|platform\/(?:overview|health|audit|owner|engines|bots(?:\/[\w-]+\/model)?|people)|team\/my-connections\/(?:apps\/[\w-]+(?:\/connect)?|mcp\/[\w-]+(?:\/(?:sign-in|key))?)|team-move-in\/[\w-]+\/done|features\/notes(?:\/[\w-]+)?|auth\/(?:email\/(?:start|verify)|pair)|pair|testing\/(?:internal-capability|org-library))$/;

/** The client rows first, in today's CLIENT_ALLOW order: what a `client` session may do (default deny: a new route is
 * admin-only until listed with `client`). A client row whose handler weighs the admin scope declares `full`. */
export const ROUTE_ACCESS: readonly RouteAccess[] = [
  { methods: ["GET"], path: /^\/api\/auth\/session$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/notifications$/, client: true, need: "self", full: "activity.view" },
  { methods: ["POST"], path: /^\/api\/notifications\/read-all$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/notifications\/[\w-]+\/read$/, client: true, need: "self" },
  // the update check only reads a version
  { methods: ["GET"], path: /^\/api\/updates\/check$/, client: true, need: "self", full: "settings-server.view" },
  { methods: ["POST"], path: /^\/api\/auth\/stream-ticket$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/auth\/logout$/, client: true, need: "self" },
  // A Team Cloud member's own phone: the code carries their address and role, never more (routes/team-phone.ts).
  { methods: ["POST"], path: /^\/api\/team\/phone-pairing$/, client: true, need: "self" },
  // The phones those codes opened: a member lists and removes their own only (routes/team-phone.ts visiblePhones).
  { methods: ["GET"], path: /^\/api\/team\/phones$/, client: true, need: "self" },
  { methods: ["DELETE"], path: /^\/api\/team\/phones\/[\w-]+$/, client: true, need: "self" },
  // Own desktop connector, bound to a private secret; listed only while features.sharedComputers is on.
  { methods: ["POST"], path: /^\/api\/shared-computers\/(?:connect|[\w-]+\/(?:poll|lease|result|disconnect))$/, feature: "sharedComputers", client: true, need: "self", full: "settings-desktops.edit" },
  { methods: ["GET"], path: /^\/api\/shared-computers$/, feature: "sharedComputers", client: true, need: "self" },
  // The same desktop's device link: a WebSocket bound to that secret too.
  { methods: ["GET"], path: /^\/api\/shared-computers\/[\w-]+\/link$/, feature: "sharedComputers", client: true, need: "self" },
  // This phone's own apps, keyed by its session (routes/phones.ts): register, poll, lease, answer.
  { methods: ["GET", "PUT", "DELETE"], path: /^\/api\/phones\/self$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/phones\/self\/jobs$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/phones\/self\/jobs\/[\w-]+\/(?:lease|result)$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/health$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/edition$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/brand$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/events$/, client: true, need: "self", content: true },
  // reads that carry no secrets
  { methods: ["GET"], path: /^\/api\/bots$/, client: true, need: "bots.view" },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+$/, client: true, need: "bots.view" },
  { methods: ["GET"], path: /^\/api\/team-map$/, client: true, need: "bots.view" },
  // a link into the organisation's Admin: identifiers only, and Admin authorizes its own visitor
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/slack-management$/, client: true, need: "bots.view" },
  { methods: ["GET"], path: /^\/api\/search$/, client: true, need: "bots.view", content: true },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages$/, client: true, need: "bots.use", content: true },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/, client: true, need: "documents.view", content: true },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/tool$/, client: true, need: "documents.view", content: true },
  // an app row's document is transcript data, read under the transcript's rules
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/app(?:\/download)?$/, client: true, need: "documents.view", content: true },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/export$/, client: true, need: "conversations.export", content: true },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/evidence(?:\.tar|\/[A-Za-z0-9-]{8,64}\/step-\d{6,12}\.jpg)?$/, client: true, need: "documents.view", content: true },
  { methods: ["GET", "POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file$/, client: true, need: "documents.view", content: true },
  { methods: ["GET"], path: /^\/api\/threads\/[\w-]+\/job$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages$/, client: true, need: "bots.use", full: "bots.approve" },
  // Only says whether a line is a stop, so the Team map knows where an @everyone line goes (routes/stop-line.ts).
  { methods: ["POST"], path: /^\/api\/stop-line$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/, client: true, need: "conversations.edit" },
  { methods: ["POST", "DELETE"], path: /^\/api\/bots\/[\w-]+\/setup-request$/, client: true, need: "bots.use", full: "bots.approve" }, // Set me up: what a typed /setup could do
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/active-branch$/, client: true, need: "conversations.edit" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/compact$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/start-fresh$/, client: true, need: "conversations.edit" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/helper-followup$/, client: true, need: "bots.use", full: "bots.edit" }, // Clinicle Intelligence's own person only: see mayFollowUp
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/interrupt$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/read$/, client: true, need: "bots.view" },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+\/steer$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/forks$/, client: true, need: "bots.use" },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+$/, client: true, need: "conversations.edit", full: "bots.edit" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/title$/, client: true, need: "conversations.edit" },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/profile$/, client: true, need: "bots.view", full: "bots.edit" },
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+$/, client: true, need: "bots.view", full: "bots.edit" }, // display fields only: see clientBotPatchViolation
  // A Team Cloud member makes a bot of their own and deletes it while nobody else can use it: the handlers refuse every
  // other session without the admin scope, and a member's bot takes only what memberBotCreateViolation allows.
  { methods: ["POST"], path: /^\/api\/bots$/, client: true, need: "bots.view", full: "bots.create" },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+$/, client: true, need: "bots.view", full: "bots.delete" },
  { methods: ["PUT"], path: /^\/api\/bots\/order$/, client: true, need: "self" }, // the fleet's display order; the handler accepts only bots the caller sees
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/respond$/, client: true, need: "bots.use", full: "bots.approve" },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/respond$/, client: true, need: "bots.use", full: "bots.approve" },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/undo$/, client: true, need: "bots.use", full: "bots.approve" }, // whoever may answer the card: see the handler
  { methods: ["GET"], path: /^\/api\/bursts\/[\w-]+$/, client: true, need: "bots.view" }, // whoever sees the chat: see the handler
  { methods: ["POST"], path: /^\/api\/bursts\/[\w-]+\/(?:run|cancel|retry|edit)$/, client: true, need: "bots.use", full: "bots.approve" }, // whoever may answer the card: see the handler
  { methods: ["PATCH"], path: /^\/api\/bots\/[\w-]+\/cards\/[\w-]+$/, client: true, need: "bots.use", full: "bots.approve" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/(?:resume|dismiss)$/, client: true, need: "bots.use", full: "bot-tools.approve" },
  // A secret only the conversation's own person may type in: kept behind the card, never in Settings (routes/secret-cards.ts).
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/save$/, client: true, need: "bots.use", full: "bot-tools.approve" },
  // Save a login: the password goes to the encrypted store, and no client route reads one back.
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/sign-in-cards\/[\w-]+\/(?:done|cancel|save-login)$/, client: true, need: "bots.use" },
  // Where a login saved from the card would fill: the host of the bot's open page, which its live view shows anyway.
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/sign-in-cards\/[\w-]+\/save-login$/, client: true, need: "bots.use" },
  // A member reaches only the bots shown to them.
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/browser\/live$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/browser\/action$/, client: true, need: "bots.use" },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/browser\/(?:stream|download\/[\w-]+)$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/browser\/upload$/, client: true, need: "bots.use" },
  // A bot's Data, read-only as a phone shows it: the sheet and tables, a page of a table or card (a catalog lookup, never
  // SQL), a chart card's picture. Running, changing and exporting stay an admin's (data/routes.ts).
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/data$/, client: true, need: "clinic-data.view" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/data\/page$/, client: true, need: "clinic-data.view" },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/data\/cards\/c_\d+\/image$/, client: true, need: "clinic-data.view" },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/status$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/(?:resume|dismiss)$/, client: true, need: "bots.use" },
  // A member signs in to their own MCP server from its card; the handler keeps an app's card and a shared server's an admin's.
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/connector-cards\/[\w-]+\/authorize$/, client: true, need: "bots.use", full: "bot-tools.approve" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/always-allow$/, client: true, need: "bots.use", full: "bots.approve" }, // must match a pending card
  // an app reaches only its own MCP server, under the bot's rules; its context is bounded text
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/apps\/[\w-]+\/(?:rpc|context)$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/groups$/, client: true, need: "rooms.view", full: "rooms.create" },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/messages$/, client: true, need: "rooms.use" },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/interrupt$/, client: true, need: "rooms.use" },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/members\/[\w-]+\/compact$/, client: true, need: "rooms.use" },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/read$/, client: true, need: "rooms.view" },
  { methods: ["DELETE"], path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+$/, client: true, need: "rooms.use" },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/queue\/[\w-]+\/steer$/, client: true, need: "rooms.use" },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/tasks$/, client: true, need: "rooms.use" },
  { methods: ["POST"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+\/forks$/, client: true, need: "rooms.use" },
  { methods: ["POST", "PATCH", "DELETE"], path: /^\/api\/groups\/[\w-]+\/tasks\/[\w-]+$/, client: true, need: "rooms.use" },
  { methods: ["PATCH"], path: /^\/api\/groups\/[\w-]+$/, client: true, need: "rooms.edit", full: "rooms.edit" }, // display fields only: see clientGroupPatchViolation
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/attachments$/, client: true, need: "documents.create", content: true },
  { methods: ["GET"], path: /^\/api\/attachments\/[\w.-]+$/, client: true, need: "documents.view", content: true },
  { methods: ["DELETE"], path: /^\/api\/attachments\/[\w.-]+$/, client: true, need: "documents.delete", content: true }, // only the uploader's, only while nothing uses it
  { methods: ["POST"], path: /^\/api\/files$/, client: true, need: "documents.create", content: true },
  // voice: labels and audio, never the key
  { methods: ["GET"], path: /^\/api\/tts\/voices$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/tts\/prepare$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/tts\/speak$/, client: true, need: "bots.use" },
  { methods: ["POST"], path: /^\/api\/speech\/transcribe$/, client: true, need: "bots.use" }, // the admin's Test of the service is not here
  // routines: the input carries no cwd or permission field
  { methods: ["GET"], path: /^\/api\/routines$/, client: true, need: "routines.view" },
  { methods: ["POST"], path: /^\/api\/routines$/, client: true, need: "routines.create", full: "routines.create" },
  { methods: ["PATCH", "DELETE"], path: /^\/api\/routines\/[\w-]+$/, client: true, need: "routines.edit" },
  { methods: ["POST"], path: /^\/api\/routines\/[\w-]+\/run$/, client: true, need: "routines.use", full: "routines.use" },
  { methods: ["POST"], path: /^\/api\/routine-runs\/[\w-]+\/(?:cancel|seen)$/, client: true, need: "routines.view" },
  { methods: ["POST"], path: /^\/api\/routine-runs\/seen-all$/, client: true, need: "routines.view" },
  // webhook list is secret-free; creating or rotating one is not
  { methods: ["GET"], path: /^\/api\/webhooks$/, client: true, need: "webhooks.view" },
  // app-event automations: the list carries no credential; creating or changing one is the owner's
  { methods: ["GET"], path: /^\/api\/app-triggers$/, client: true, need: "webhooks.view" },
  // counts and lines from the threads this viewer can see; engine and app fixes only for an admin
  { methods: ["GET"], path: /^\/api\/today$/, client: true, need: "self", full: "settings-ai.view" },
  // configured-or-not booleans; the handler strips the few identifying fields for clients
  { methods: ["GET"], path: /^\/api\/config$/, client: true, need: "self", full: "settings-server.view" },
  // a person's own "About you" on a Team Cloud
  { methods: ["GET", "PUT"], path: /^\/api\/me$/, client: true, need: "self" },
  // whether the person saw their own welcome to the team, and its steps they finished (team-welcome.ts)
  { methods: ["PUT"], path: /^\/api\/me\/welcome$/, client: true, need: "self" },
  // their own "Email me when I'm away" switch on a Team Cloud
  { methods: ["GET", "PUT"], path: /^\/api\/me\/away-emails$/, client: true, need: "self" },
  // what a bot remembers about the signed-in person on a Team Cloud: their own layer only (routes/bot-memory.ts ownLayer)
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/memory\/mine$/, client: true, need: "bots.use", content: true },
  { methods: ["GET", "PUT", "DELETE"], path: /^\/api\/bots\/[\w-]+\/memory\/mine\/file$/, client: true, need: "bots.use", content: true },
  // a Team Cloud member sharing their own private conversation, and saving a line to a bot's team memory: the handler
  // lets only the conversation's person share it and only its author or an admin remove a line (routes/conversation-share.ts)
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/share$/, client: true, need: "conversations.edit" },
  // a clinic server's person sharing a conversation they started with named colleagues: the handler lets only its starter
  // change who it is shared with (routes/clinic-conversation-people.ts)
  { methods: ["GET", "PUT"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+\/people$/, client: true, need: "conversations.edit" },
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/memory\/team$/, client: true, need: "bots.use", full: "bots.edit" },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/memory\/team\/[\w-]+$/, client: true, need: "bots.use", full: "bots.edit" },
  // a Team Cloud's member moving a bot of their own in: it answers with a sign-in for that one bot
  { methods: ["POST"], path: /^\/api\/team-move-in$/, client: true, need: "self" },
  // a Team Cloud member's own connections: only the session's own person, never a value back
  { methods: ["GET"], path: /^\/api\/team\/my-connections$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/team\/my-connections\/(?:apps\/[\w-]{1,64}\/connect|mcp\/[a-z][a-z0-9_-]{0,31}\/sign-in)$/, client: true, need: "self" },
  { methods: ["PUT"], path: /^\/api\/team\/my-connections\/mcp\/[a-z][a-z0-9_-]{0,31}\/key$/, client: true, need: "self" },
  { methods: ["DELETE"], path: /^\/api\/team\/my-connections\/(?:apps\/[\w-]{1,64}|mcp\/[a-z][a-z0-9_-]{0,31})$/, client: true, need: "self" },
  // a Team Cloud member's own saved secrets, by name only: the handler lists and deletes the session's own alone (routes/vault.ts)
  { methods: ["GET"], path: /^\/api\/vault$/, client: true, need: "self" },
  { methods: ["DELETE"], path: /^\/api\/vault\/secrets\/[\w-]{1,128}$/, client: true, need: "self" },
  // the person opened the app: their own brief on a Team Cloud, nothing recorded for anyone else
  { methods: ["POST"], path: /^\/api\/presence\/active$/, client: true, need: "self" },
  // which shared conversation a team member's window shows: the handler keeps only one they and others may read
  { methods: ["POST"], path: /^\/api\/presence\/here$/, client: true, need: "self" },
  // what a bot asks of this person: their own questions and approvals only
  { methods: ["GET"], path: /^\/api\/needs-you$/, client: true, need: "self" },
  // a person's own inbox: its lines, how many wait, and one of them read or done; the handler serves the session's own alone
  { methods: ["GET"], path: /^\/api\/inbox(?:\/count)?$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/inbox\/[\w-]+\/(?:read|done)$/, client: true, need: "self" },
  // who a Team Cloud bot can report to, and handing over a bot the member owns: the handler checks who may
  { methods: ["GET"], path: /^\/api\/team\/people$/, client: true, need: "self", full: "people.view" },
  // a department's people: the handler shows a manager only the departments they manage, and lets them change only who is
  // in one; its managers and access stay an admin's (routes/team-roles.ts)
  { methods: ["GET"], path: /^\/api\/teams\/people$/, client: true, need: "self", full: "departments.view" },
  { methods: ["PUT", "PATCH"], path: /^\/api\/teams\/[^/]{1,400}\/people$/, client: true, need: "self", full: "departments.edit" },
  // the workspace's banner picture: everyone signed in here sees it; changing it (PUT, DELETE) is an admin's
  { methods: ["GET"], path: /^\/api\/workspace\/banner$/, client: true, need: "self" },
  // the project's announcement cards, the same public file for everyone (routes/announcements.ts)
  { methods: ["GET"], path: /^\/api\/announcements$/, client: true, need: "self" },
  // a teammate's picture: the handler serves it to the team's own members only
  { methods: ["GET"], path: /^\/api\/team\/people\/p_[\w-]{22}\/picture$/, client: true, need: "self" },
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/reports-to$/, client: true, need: "bots.view", full: "bot-tools.edit" },
  // a Team Cloud bot's sharing: the handler lets only someone who can edit the bot change it
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/access$/, client: true, need: "bots.view", full: "bot-tools.edit" },
  // a bot's Knowledge Base: the handler weighs who may read, ask, add, edit, remove and switch it
  { methods: ["GET", "POST", "PATCH", "DELETE"], path: /^\/api\/bots\/[\w-]+\/knowledge(?:\/(?:ask|damaged|[a-f\d]{64}))?$/, client: true, need: "bots.view", full: "knowledge.edit" },
  { methods: ["PUT"], path: /^\/api\/bots\/[\w-]+\/knowledge\/enabled$/, client: true, need: "bots.view", full: "knowledge.edit" },
  // uploading a PDF (the handler needs the right to edit), and opening a source's original PDF (the right to ask)
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/knowledge\/pdf$/, client: true, need: "bots.view", full: "knowledge.edit" },
  { methods: ["GET"], path: /^\/api\/bots\/[\w-]+\/knowledge\/[a-f\d]{64}\/original$/, client: true, need: "bots.view", full: "knowledge.view" },
  // the Knowledge Bases overview: the handler lists only agents whose Knowledge Base this person looks after
  { methods: ["GET"], path: /^\/api\/knowledge-bases$/, client: true, need: "bots.view", full: "knowledge.view" },
  // V1's governed agent platform (be/ai/server/routes/agent-platform.ts, group-managers.ts):
  // a person's own governed memory, actions, runs and access; the handler acts only for the session's own principal
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/(?:memory|actions|runs|follow-ups|access\/[\w-]+)$/, client: true, need: "clinic-data.use" },
  { methods: ["DELETE"], path: /^\/api\/agent-platform\/me\/memory\/[\w-]+$/, client: true, need: "clinic-data.use" },
  // the session's own orchestrator and the bots it routes to; the handler resolves only the session's own principal
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/orchestrator$/, client: true, need: "clinic-data.use" },
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/managed-groups$/, client: true, need: "self" },
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/sql-agents$/, client: true, need: "clinic-data.use" },
  { methods: ["PUT"], path: /^\/api\/agent-platform\/me\/managed-groups\/[\w-]{1,128}\/members$/, client: true, need: "self" },
  // the requester (or an administrator) decides an action; the handler checks which
  { methods: ["POST"], path: /^\/api\/agent-platform\/actions\/[\w-]+\/(?:approve|reject)$/, client: true, need: "self" },
  // a data question to a bot the person may use; the handler answers only from the person's own grants
  { methods: ["POST"], path: /^\/api\/agent-platform\/analytics\/ask$/, client: true, need: "clinic-data.use" },
  // the governed semantic layer (routes/agent-platform-semantic.ts): the handler acts as the session's own principal and the
  // layer checks that person's right to explain or approve on every call; a member with neither reads the approved
  // glossary, resolves a word against what they are granted, rates their own answers and resumes their own questions
  { methods: ["GET"], path: /^\/api\/agent-platform\/semantic\/(?:overview|glossary|onboarding|proposals|clarifications|definitions|examples|index)$/, client: true, need: "clinic-data.use" },
  { methods: ["GET"], path: /^\/api\/agent-platform\/semantic\/(?:onboarding|clarifications|definitions|runs)\/[\w-]{1,128}$/, client: true, need: "clinic-data.use" },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/(?:resolve|feedback|definitions|documents)$/, client: true, need: "clinic-data.use" },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/clarifications\/[\w-]{1,128}\/(?:answer|approve|reject|resolve-conflict|cancel)$/, client: true, need: "clinic-data.use" },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/definitions\/[\w-]{1,128}\/(?:approve|reject|submit|deprecate|revalidate)$/, client: true, need: "clinic-data.use" },
  { methods: ["POST"], path: /^\/api\/agent-platform\/semantic\/(?:onboarding\/[\w-]{1,128}\/advance|examples\/[\w-]{1,128}\/review|runs\/[\w-]{1,128}\/resume)$/, client: true, need: "clinic-data.use" },
  // a bot's API: anyone who sees the bot reads whether it is on; the handler lets only someone who can edit the bot change it
  { methods: ["GET", "POST"], path: /^\/api\/bots\/[\w-]+\/bot-api$/, client: true, need: "webhooks.view", full: "webhooks.edit" },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/bot-api\/new-key$/, client: true, need: "webhooks.view", full: "webhooks.edit" },
  // asking to chat with a team bot one can view: the handler puts a card in the inbox of whoever can let them in
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/access-request$/, client: true, need: "bots.view" },
  // what the viewer's own bots put online, from conversations they can read; the handler deletes only what is theirs
  { methods: ["GET"], path: /^\/api\/published-apps(?:\/framing)?$/, client: true, need: "documents.view", content: true },
  { methods: ["POST"], path: /^\/api\/published-apps\/delete$/, client: true, need: "documents.delete", content: true },
  // The staff-list check and the import behind it (SPEC-P34 P5 §3.6, S34-8, routes/people-import.ts): creating people, at `all`.
  { methods: ["POST"], path: /^\/api\/people\/import\/dry-run$/, need: "people.create" },
  { methods: ["POST"], path: /^\/api\/people\/import$/, need: "people.create" },
  // a clinic's people: the handler weighs the owner, admins, heads and staff (routes/people.ts, people-rules.ts)
  { methods: ["GET", "POST"], path: /^\/api\/people$/, client: true, need: "self", full: "people.create" },
  { methods: ["PATCH"], path: /^\/api\/people\/u_[\w-]{16}$/, client: true, need: "self", full: "people.edit" },
  { methods: ["POST"], path: /^\/api\/people\/(?:owner|u_[\w-]{16}\/password-reset)$/, client: true, need: "self", full: "people.edit" },
  // a person's own password: the handler checks the current one
  { methods: ["POST"], path: /^\/api\/me\/password$/, client: true, need: "self" },
  // Clinicle support's routes: the handler answers only a platform session (routes/platform.ts)
  { methods: ["GET"], path: /^\/api\/platform\/(?:overview|audit)$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/platform\/(?:owner|people\/u_[\w-]{16}\/password-reset)$/, client: true, need: "self" },
  // A Python feature's own rows, keyed on the signed person (python-app/groups.ts featureGroup); one line per feature.
  { methods: ["GET", "POST", "DELETE"], path: /^\/api\/features\/notes(?:\/[\w-]{1,64})?$/, feature: "pythonApp", client: true, need: "self" },
  // Not in today's CLIENT_ALLOW: heads' department requests (G4, decision 9, routes/access.ts). A head lists and withdraws
  // their own; whoever holds departments.approve on its department answers one, and so does a colleague it was handed to
  // (SPEC-P6 D). The handler checks each request.
  { methods: ["GET"], path: /^\/api\/access\/requests$/, client: true, need: "departments.edit", delegated: "departments.approve" },
  { methods: ["DELETE"], path: /^\/api\/access\/requests\/[\w-]+$/, client: true, need: "departments.edit" },
  { methods: ["POST"], path: /^\/api\/access\/requests\/[\w-]+\/(?:approve|deny)$/, client: true, need: "departments.approve", delegated: "departments.approve" },
  // Not in today's CLIENT_ALLOW either: the permission editor (PLAN C5, routes/access.ts). The catalog and one's own
  // permissions are everyone's; the rest is access.*, which the handler asks again with the guard rails (guard.ts).
  { methods: ["GET"], path: /^\/api\/access\/(?:catalog|me)$/, client: true, need: "self" },
  // Approvals handed to a colleague (SPEC-P6 D): everyone signed in, and the handler weighs who may do what. The limit is the
  // owner's, asked in the handler.
  { methods: ["GET", "POST"], path: /^\/api\/access\/delegations$/, client: true, need: "self" },
  { methods: ["PUT"], path: /^\/api\/access\/delegations\/limit$/, client: true, need: "self" },
  { methods: ["POST"], path: /^\/api\/access\/delegations\/dl_[\w-]{16}\/revoke$/, client: true, need: "self" },
  // The API tools checked by role (SPEC-P34 P4 §3.3, routes/access-import.ts): listed to the editor's readers, changed by
  // an admin only (S-2); the handler also asks access.edit at `all`.
  { methods: ["GET"], path: /^\/api\/access\/api-tools$/, client: true, need: "access.view" },
  { methods: ["PUT", "DELETE"], path: /^\/api\/access\/api-tools\/[^/]{5,400}$/, client: true, need: "data-sources.edit" },
  // The role import (SPEC-P34 P4 §3.3 row P4-1): it makes roles, so access.create; the handler also asks access.edit.
  { methods: ["POST"], path: /^\/api\/access\/roles\/import$/, client: true, need: "access.create" },
  { methods: ["GET"], path: /^\/api\/access\/(?:roles(?:\/[\w-]+(?:\/(?:people|history))?)?|people\/u_[\w-]{16})$/, client: true, need: "access.view" },
  { methods: ["PATCH"], path: /^\/api\/access\/(?:roles\/[\w-]+|people\/u_[\w-]{16})$/, client: true, need: "access.edit" },
  { methods: ["POST"], path: /^\/api\/access\/people\/bulk$/, client: true, need: "access.edit" },
  { methods: ["POST"], path: /^\/api\/access\/roles$/, client: true, need: "access.create" },
  { methods: ["DELETE"], path: /^\/api\/access\/roles\/[\w-]+$/, client: true, need: "access.delete" },
  // uploading a document of any kind, as a PDF is uploaded (the handler needs the right to edit)
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/knowledge\/document$/, client: true, need: "bots.view", full: "knowledge.edit" },
  // Admin routes, each held at scope `all` (§A-3.3). First Admin's fixed key, as today: methods these handlers refuse
  // (405) or nobody serves, routes answered before the gate (sign-in, pairing, hosted health) or off a clinic (Team Cloud,
  // Clinicle support, a Python feature switched off), and test-only routes. No grantable key reaches them.
  // The owner's read of what Clinicle support did (owner-only, never stored); the handler answers every other method 405.
  { methods: ANY, path: /^\/api\/support-log$/, need: "owner-support-log.view" },
  { methods: ANY, path: UNSERVED, need: "system.unlisted", why: "no handler serves these methods to a clinic person session" },
  // S-1: a thread's raw events, and every other method on a conversation's routes: no grantable key reads a conversation.
  { methods: ANY, path: /^\/api\/threads\/[\w-]+(?:\/?$|\/(?:events|evidence|export|job|messages|respond|undo)(?:\/|\.|$))/, need: "system.unlisted" },
  // Then by area: GET is the area's view, other methods its edit unless the area names create or delete. Only an admin
  // holds the S-2 keys; the rest elevate only whoever is given them at `all`.
  { methods: ["GET"], path: /^\/api\/agent-platform\/access-map$/, need: "access-map.view" },
  { methods: ["POST"], path: /^\/api\/agent-platform\/access-map\/apply$/, need: "access-map.edit" },
  { methods: ["PUT"], path: /^\/api\/agent-platform\/access-map\/layout$/, need: "access-map.edit" },
  { methods: ["GET"], path: /^\/api\/agent-platform\/group-managers\/[\w-]{1,128}$/, need: "access-map.view" },
  { methods: ["PUT"], path: /^\/api\/agent-platform\/group-managers\/[\w-]{1,128}$/, need: "access-map.edit" },
  { methods: ["GET"], path: /^\/api\/agent-platform\/me\/managed-groups\/[\w-]{1,128}\/members$/, need: "access-map.view" },
  { methods: ["GET"], path: /^\/api\/admin-activity$/, need: "activity.view" },
  { methods: ["GET"], path: /^\/api\/admin-activity\.csv$/, need: "activity.export" },
  { methods: ["GET"], path: /^\/api\/agent-platform\/audit$/, need: "activity.view" },
  { methods: ["GET"], path: /^\/api\/agent-platform\/overview$/, need: "settings-builder.view" },
  // Activity: logs filtered by what the viewer sees (threadShown), and the conversation list's existence only.
  { methods: ["GET"], path: /^\/api\/(?:decisions|usage)\.csv$/, need: "activity.export" },
  { methods: ANY, path: /^\/api\/(?:decisions|usage(?:\.csv|\/traces(?:\/[^/]{1,600})?)?|computers\/usage|clinic\/conversations|bots\/[\w-]+\/activity)$/, need: "activity.view" },
  // A bot's setup: its computer, tools, skills, soul, memory, model, cards and requests (S-2: bot-tools).
  { methods: ["GET"], path: BOT_SETUP, need: "bot-tools.view" },
  { methods: WRITE, path: BOT_SETUP, need: "bot-tools.edit" },
  { methods: ["GET"], path: /^\/api\/(?:team-memory|profile\/learned|threads\/[\w-]+\/share-skill)(?:\/|$)/, need: "bot-tools.view" },
  { methods: WRITE, path: /^\/api\/(?:team-memory|profile\/learned|threads\/[\w-]+\/share-skill)(?:\/|$)/, need: "bot-tools.edit" },
  // A webhook's address is its live credential, as rotating it hands out (routes/webhooks.ts): not the list's view.
  { methods: ["GET"], path: /^\/api\/webhooks\/[\w-]+\/address$/, need: "webhooks.edit" },
  { methods: ["GET"], path: /^\/api\/(?:webhooks|app-triggers)(?:\/|$)/, need: "webhooks.view" },
  { methods: ["POST"], path: /^\/api\/(?:webhooks|app-triggers)$/, need: "webhooks.create" },
  { methods: ["DELETE"], path: /^\/api\/(?:webhooks|app-triggers)(?:\/|$)/, need: "webhooks.delete" },
  { methods: WRITE, path: /^\/api\/(?:webhooks|app-triggers)(?:\/|$)/, need: "webhooks.edit" },
  { methods: ["GET"], path: ROOMS, need: "rooms.view" },
  { methods: ["DELETE"], path: ROOMS, need: "rooms.delete" },
  { methods: WRITE, path: ROOMS, need: "rooms.edit" },
  { methods: ["GET"], path: ROUTINES, need: "routines.view" },
  { methods: ["DELETE"], path: ROUTINES, need: "routines.delete" },
  { methods: WRITE, path: ROUTINES, need: "routines.edit" },
  // Departments: create, rename and delete (routes/sidebar-sections.ts).
  { methods: ["GET"], path: /^\/api\/sidebar-sections$/, need: "departments.view" },
  { methods: ["POST"], path: /^\/api\/sidebar-sections$/, need: "departments.create" },
  { methods: ["DELETE"], path: /^\/api\/sidebar-sections$/, need: "departments.delete" },
  { methods: WRITE, path: /^\/api\/sidebar-sections$/, need: "departments.edit" },
  // Devices: pairing codes and sessions; an admin-scope code and the owner's sessions are the owner's (index.ts, K12).
  { methods: ["GET"], path: DEVICES, need: "settings-devices.view" },
  { methods: ["DELETE"], path: DEVICES, need: "settings-devices.delete" },
  { methods: WRITE, path: DEVICES, need: "settings-devices.create" },
  { methods: ["GET"], path: /^\/api\/sqlserver-connections$/, need: "data-sources.view" },
  { methods: ["POST"], path: /^\/api\/sqlserver-connections$/, need: "data-sources.create" },
  { methods: ["DELETE"], path: /^\/api\/sqlserver-connections\/[^/]+$/, need: "data-sources.delete" },
  { methods: ANY, path: /^\/api\/(?:sqlserver-connections(?:\/[^/]+(?:\/(?:checks|schema|disable|enable))?)?|data-room\/(?:status|files|sync|coneshare(?:\/rooms)?))$/, need: "data-sources.edit" },
  // What Clinicle support did on the clinic: the handler shows it to the owner and admins (routes/people.ts).
  { methods: ANY, path: /^\/api\/clinic\/support-notices(?:\/seen)?$/, need: "people.view" },
  // Settings, family by family; the bot defaults' avatar picture is an image engine's.
  { methods: ANY, path: /^\/api\/bot-defaults\/avatar$/, need: "settings-ai.edit" },
  // The licence: its handler then lets only the owner and Clinicle support through (licensing/host.ts).
  ...settings("settings-server", /^\/api\/licensing(?:\/|$)/),
  ...settings("settings-ai", /^\/api\/(?:instances|cli-candidates|cli-test|decider|speech\/test|tts\/voices\/add|images|limit-resets|keys\/test|health\/engines|plan-usage|live|documents\/health)(?:\/|$)/),
  ...settings("settings-bots", /^\/api\/(?:bot-defaults|bot-presets|org-library|team-library|skills-library|bot-moves|teams\/(?:import|export|scout)|section-context|helpers\/suggestion)(?:\/|$)/),
  // A desktop's viewer and a USB phone's screen hand out control, a WebSocket's GET included (request-auth.ts).
  { methods: ANY, path: /^\/api\/(?:desktop-viewer\/|usb-phones\/[^/]+\/stream$)/, need: "settings-desktops.edit" },
  ...settings("settings-desktops", /^\/api\/(?:computers|local-computer|browser-sites|browser-engine|shared-computers|desktop|team-computers|phones|usb-phones|web-panels)(?:\/|$)/),
  ...settings("settings-connections", /^\/api\/(?:connectors|cloud-connections|logins|mcp\/servers|email|postiz|x|team\/connection-scopes|calendar-calls)(?:\/|$)/),
  // PATCH /api/config's owner keys stay the owner's (configRefusal).
  ...settings("settings-server", /^\/api\/(?:config|settings\/custom-domain|workspace\/banner|updates\/server|time-zone|sites|places|move|sync|fleet|python\/health|seats)(?:\/|$)/),
  ...settings("settings-data", /^\/api\/(?:attachment-storage|setup-import|cloud-send)(?:\/|$)/),
  // The owner's: admin-only here as today, the handler asking owner-backups.* (held with ownerAuthority only).
  { methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], path: /^\/api\/workspace-backup\//, need: "system.unlisted" },
  // Turn calls (capability bearer): a person session reaches them only as an admin, as today. `tool` is what the person
  // the turn acts for must hold (§A-3.3 tools; the handler asks it through toolRefusal).
  turn("bots.use", /^\/api\/internal\/(?:threads(?:\/[\w-]+\/close)?|post-to-thread|coordinate-bots|retry-thread|agents|assignment-status)$/),
  turn("rooms.use", /^\/api\/internal\/(?:post-to-room|rooms|room-targets)$/),
  turn("documents.create", /^\/api\/internal\/(?:attach-file|documents\/[\w-]+|apps\/publish|pages\/(?:publish|unpublish))$/),
  turn("bots.use", /^\/api\/internal\/knowledge\/(?:search|base)$/),
  turn("clinic-data.use", /^\/api\/internal\/(?:platform|data)\/mcp$/),
  turn("bots.create", /^\/api\/internal\/create-bot$/),
  turn("rooms.create", /^\/api\/internal\/create-room$/),
  turn("rooms.edit", /^\/api\/internal\/manage-room$/),
  turn(null, /^\/api\/internal\/(?:profile-requests|model-requests|skills\/stage)$/, "a card, answered under bots.approve (K16)"),
  turn(null, /^\/api\/internal\/(?:team-setup-requests|trigger-requests|connectors\/(?:request|mcp)|mcp-servers|team-memory)$/, "a card, answered under bot-tools.approve (K16)"),
  turn(null, /^\/api\/internal\/bot-deletion-requests$/, "a card, answered under bots.delete"),
  turn(null, /^\/api\/internal\/(?:memory(?:\/log)?|session-read|session-search|request-credential|request-sign-in|voice-note|images\/generate|(?:research|x)\/[\w-]+|people\/message|notifications(?:\/read)?|devs\/report)$/, "the turn's own audience (K14)"),
  turn(null, /^\/api\/internal\/(?:computer-control|computer\/(?:mcp|select|journal)|browser\/mcp|vm-exec|fill-login|phone\/claim|device\/mcp|shared-computers|computer-asks|cloud-computer\/reset|email\/mcp|meetings\/[\w-]+|lent\/mcp\/.+|mcp-http\/.+)$/, "runs as the bot, set up under bot-tools.edit (S-5)"),
  turn(null, /^\/api\/internal\/(?:engine-limits|helpers\/(?:decide|extract)|waits(?:\/cancel)?|box-probe)$/, "the turn's own plumbing: limits, helpers and waits, no person's power"),
  turn(null, /^\/api\/internal\/(?:hook|tool-result|tool-timing|options-card|skills|bursts|goal-decide|models|team-library|team-setup-catalog|triggers|trigger-events|connectors\/find)?$/, "the turn's own plumbing: hooks, results, cards and catalogs, no person's power"),
  // HEAD and OPTIONS reach the gate (index.ts resolves auth before any route) and no /api handler serves them.
  { methods: ["HEAD", "OPTIONS"], path: /^\/api\//, need: "system.unlisted", why: "no /api handler serves HEAD or OPTIONS" },
];

/** The first row for this request, in the table's order, skipping a row whose feature is off (requiredScope's rule). */
export function routeAccess(method: string, path: string, features: ScopeFeatures, routes: readonly RouteAccess[] = ROUTE_ACCESS): RouteAccess | null {
  const upper = method.toUpperCase();
  return routes.find((rule) => (!rule.feature || features[rule.feature] === true) && rule.path.test(path) && rule.methods.includes(upper)) ?? null;
}

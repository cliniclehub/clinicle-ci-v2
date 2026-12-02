// Frozen at roles/phase0-base (8fa95ecf74185d8f4d3d0dab853ab200dd98a31e): every place the server code asks request-auth.ts
// ownerOrAdmin or host/people-host.ts ownerAuthority, as data (SPEC §D-3.3). Made by grep for the two names in the non-test
// server source, less imports, comments, declarations and the definitions, and read by hand for the route each serves.
// `route` is a request that reaches the check; null where none does directly (a host-socket answer, or a line that only
// passes the check on). Handler equivalence (T5) asks each of these per actor. It never changes after the step-0 commit.

export type OwnerCheck =
  /** request-auth.ts ownerOrAdmin: owner-trust loopback, or a session with the admin scope. */
  | "ownerOrAdmin"
  /** host/people-host.ts ownerAuthority: the owner, the machine's owner, or an admin while no owner is set. */
  | "ownerAuthority"
  /** A dependency named ownerOrAdmin that reads roleOf (owner or admin) instead. */
  | "ownerOrAdminRole";

export interface OwnerSite {
  /** Relative to be/ai/server. */
  file: string;
  line: number;
  check: OwnerCheck;
  route: { method: string; path: string } | null;
  what: string;
}

const at = (method: string, path: string) => ({ method, path });

export const OWNER_SITES: readonly OwnerSite[] = [
  { file: "host/agent-platform-host.ts", line: 243, check: "ownerOrAdmin", route: null, what: "the Python app's host socket: checking a SQL connection and keeping, rebinding or removing a secret (with Principal.admin)" },
  { file: "host/brief.ts", line: 548, check: "ownerOrAdmin", route: at("POST", "/api/bots/x0/messages"), what: "dismissing the morning brief card" },
  { file: "host/helper-suggestion.ts", line: 86, check: "ownerOrAdmin", route: at("POST", "/api/helpers/suggestion/not-now"), what: "Not now on the helper key suggestion" },
  { file: "host/phones.ts", line: 79, check: "ownerOrAdmin", route: at("GET", "/api/phones/self"), what: "whose phones a desktop owner's request uses" },
  { file: "host/phones.ts", line: 144, check: "ownerOrAdmin", route: at("GET", "/api/phones"), what: "listing and removing phones (routes/phones.ts isAdmin, also DELETE /api/phones/:id)" },
  { file: "host/phones.ts", line: 160, check: "ownerOrAdmin", route: at("PATCH", "/api/routines/x0"), what: "an edit by anyone else makes a routine no longer the owner's" },
  { file: "index.ts", line: 3107, check: "ownerOrAdmin", route: null, what: "passes the check to host/phones.ts (its sites are listed there)" },
  { file: "index.ts", line: 12855, check: "ownerOrAdminRole", route: at("GET", "/api/clinic/conversations"), what: "the clinic's conversation list (routes/clinic-conversations.ts:29)" },
  { file: "index.ts", line: 12857, check: "ownerOrAdmin", route: at("POST", "/api/presence/active"), what: "presence counts the owner's arrival (routes/presence.ts isOwner)" },
  { file: "index.ts", line: 15305, check: "ownerOrAdmin", route: at("POST", "/api/routines"), what: "a routine made by the owner keeps the owner's phones" },
  { file: "index.ts", line: 15314, check: "ownerOrAdmin", route: at("POST", "/api/routines/x0/run"), what: "a run the owner started" },
  { file: "routes/access-map.ts", line: 34, check: "ownerOrAdmin", route: at("GET", "/api/agent-platform/access-map"), what: "the Access Map (with Principal.admin)" },
  { file: "routes/agent-platform.ts", line: 72, check: "ownerOrAdmin", route: at("GET", "/api/agent-platform/audit"), what: "an agent platform administrator (with Principal.admin)" },
  { file: "routes/bot-knowledge.ts", line: 182, check: "ownerOrAdmin", route: at("GET", "/api/bots/x0/knowledge"), what: "who edits a bot's Knowledge Base" },
  { file: "routes/bot-knowledge.ts", line: 183, check: "ownerOrAdmin", route: at("POST", "/api/bots/x0/knowledge/ask"), what: "who asks a bot's Knowledge Base" },
  { file: "routes/bot-knowledge.ts", line: 184, check: "ownerOrAdmin", route: at("PUT", "/api/bots/x0/knowledge/enabled"), what: "who switches a bot's Knowledge Base on or off" },
  { file: "routes/clinic-conversations.ts", line: 29, check: "ownerOrAdminRole", route: at("GET", "/api/clinic/conversations"), what: "the clinic's conversation list" },
  { file: "routes/data-room.ts", line: 14, check: "ownerOrAdmin", route: at("GET", "/api/data-room/status"), what: "the Data Room (also /files and /sync)" },
  { file: "routes/group-managers.ts", line: 40, check: "ownerOrAdmin", route: at("PUT", "/api/agent-platform/group-managers/x0"), what: "managing an agent platform group's managers" },
  { file: "routes/instances.ts", line: 128, check: "ownerOrAdmin", route: at("GET", "/api/instances/ollama"), what: "looking for Ollama" },
  { file: "routes/instances.ts", line: 138, check: "ownerOrAdmin", route: at("GET", "/api/instances/x0.y/ollama"), what: "what an Ollama server holds" },
  { file: "routes/notifications.ts", line: 36, check: "ownerOrAdmin", route: at("GET", "/api/notifications"), what: "which notifications a request sees" },
  { file: "routes/setup-request.ts", line: 44, check: "ownerOrAdmin", route: at("DELETE", "/api/bots/x0/setup-request"), what: "cancelling another person's setup request" },
  { file: "routes/sqlserver-connections.ts", line: 97, check: "ownerOrAdmin", route: at("GET", "/api/sqlserver-connections"), what: "database connections (with Principal.admin)" },
  { file: "routes/tasks.ts", line: 297, check: "ownerOrAdmin", route: at("PATCH", "/api/bots/x0/tasks/x0"), what: "updateBotDefault: a conversation's model becomes the bot's default" },
  { file: "routes/team-roles.ts", line: 90, check: "ownerOrAdmin", route: at("PUT", "/api/teams/x0/people"), what: "changing a department's people (a head only their own)" },
  { file: "host/people-host.ts", line: 408, check: "ownerAuthority", route: at("DELETE", "/api/auth/sessions/x0"), what: "signing the owner out (sessionRevokeRefusal)" },
  { file: "host/people-host.ts", line: 433, check: "ownerAuthority", route: at("PATCH", "/api/config"), what: "the clinic's rules, record keeping and sign-in admins (configRefusal)" },
  { file: "index.ts", line: 12512, check: "ownerAuthority", route: at("POST", "/api/workspace-backup/export"), what: "backups and data export, rechecked inside the exclusive gate" },
  { file: "index.ts", line: 12543, check: "ownerAuthority", route: at("GET", "/api/workspace-backup/status"), what: "backups and data export (every /api/workspace-backup/* route)" },
  { file: "index.ts", line: 13442, check: "ownerAuthority", route: at("POST", "/api/auth/pairing"), what: "an admin pairing code on a shared clinic server" },
];

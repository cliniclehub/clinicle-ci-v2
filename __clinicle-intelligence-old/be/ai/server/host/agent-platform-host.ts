import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";

import type { AccessMapPerson } from "../../shared/access-map.ts";
import { defaultCapabilityConfig, sqlAgentTemplateAvailable, type PlatformPerson } from "../../shared/agent-platform.ts";
import { LOCKED_TIERS } from "../../shared/clinic-data.ts";
import { scrubHeldSecrets } from "../../shared/redact.ts";
import { onlySpacesAndQuotes, VAULT_SECRET_NAME_MAX } from "../../shared/vault.ts";
import { userError } from "../user-errors.ts";
import { createAgentPlatform, type AgentPlatform, type AgentPlatformDeps } from "../agent-platform/platform.ts";
import { platformDbPath, type PlatformWriter } from "../agent-platform/db.ts";
import { mssqlDriver } from "../agent-platform/mssql-driver.ts";
import { principalLabel, type Principal } from "../agent-platform/principal.ts";
import { workflowCallAgents, type TurnIdentity } from "../agent-platform/runtime-tools.ts";
import { START_WORKFLOW_SHAPE } from "../agent-platform/workflows.ts";
import { taskToolInput } from "../agent-platform/schemas.ts";
import { sameSecretOwner, sqlSecretOwner, toolSecretOwner, type SecretOwner } from "../agent-platform/secret-owner.ts";
import { connectorSaveInput, connectorSlug, type SqlDataRules, type SqlDriver } from "../agent-platform/sql-connectors.ts";
import type { KnowledgeStore } from "../knowledge-base/store.ts";
import { personKey } from "../person-key.ts";
import type { PlatformConnectorRef, PlatformSecretOwner, PlatformSecretTarget } from "../python-app/groups.ts";
import { PYTHON_APP_UNAVAILABLE } from "../python-app/forward.ts";
import type { PlatformHostSources, PlatformRefusal } from "../python-app/host.ts";
import type { PlatformMcpClient } from "../python-app/platform-mcp.ts";
import type { PlatformTicks } from "../python-app/platform-ticks.ts";
import type { PlatformWriterClient } from "../python-app/platform-writer.ts";
import { allows, ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { createAgentPlatformRoutes } from "../routes/agent-platform.ts";
import { createPlatformInternalRoute, type PlatformDataRule, type PlatformToolForward } from "../routes/agent-platform-internal.ts";
import { createGroupManagerRoutes } from "../routes/group-managers.ts";
import { databaseConnectorInput } from "../routes/sqlserver-connections.ts";
import { createPlatformReads, type PlatformReadDeps } from "../python-app/platform-read.ts";
import type { TeamPeople } from "../team-people.ts";
import type { VaultStore } from "../vault-store.ts";
import type { SqlServerConnectorWrites } from "../data/sqlserver.ts";
import type { ClinicPrincipals } from "./clinic-principal.ts";
import { createPlatformLedger, DELIVERY_ATTEMPTS_MAX, PLATFORM_LEDGER_FILE, PlatformLedgerLost } from "./platform-ledger.ts";

interface HostBot { id: string; name: string; description: string; hidden?: boolean; defaultBot?: unknown; visibility?: unknown; access?: { everyone: string; people: Record<string, string> } }

export interface AgentPlatformHostDeps {
  dataDir: string;
  bots: () => readonly HostBot[];
  bot: (id: string) => HostBot | null | undefined;
  knowledge: KnowledgeStore;
  /** `addSecret` is used only while the Python app writes the store, and is then required. */
  vault: Pick<VaultStore, "saveSecret" | "secret" | "removeSecret"> & Partial<Pick<VaultStore, "addSecret">>;
  /** The team roster on a Team Cloud, else null. */
  teamPeople: () => Array<{ email: string; role: "owner" | "admin" | "member"; leftAt?: number }> | null;
  sessions: () => ReadonlyArray<{ email?: string; scopes: readonly string[]; token?: true }>;
  sessionLive?: (id: string) => boolean;
  signIn: () => { admins: string[]; members: string[] };
  platformOwnerEmail?: string;
  passwordAccounts?: () => ReadonlyArray<{ username: string; scopes: readonly string[] }>;
  personName?: (email: string) => string | undefined;
  leftTeam?: (email: string) => boolean;
  /** Whether people other than the owner use this server: then a turn with no proven person acts for nobody. */
  shared: () => boolean;
  /** The person key of whoever's own message started this exact turn generation, or null. */
  provenPerson: (turn: TurnIdentity) => string | null;
  messagesFor: (threadId: string) => ReadonlyArray<{ role: string; at: number; text?: string; kind?: string }>;
  sqlDriver?: SqlDriver;
  /** A clinic server's data rules (merge E2, R5, R6), wired in index.ts: second-admin approval and placement for the
   * registry, the department rule for the platform's SQL tools and the SQL Agent panel. Absent: main's behaviour. */
  dataRules?: SqlDataRules & {
    platformTools?: () => PlatformDataRule | undefined;
    panelRefusal?: (auth: RequestAuth, botId: string) => { bot: string; department: string } | null;
  };
  /** A clinic server's people.db (host/clinic-principal.ts): while active it alone says who a session or a turn is and
   * who is listed, the environment's platform owner is ignored and group managers are off. */
  clinic?: ClinicPrincipals;
  /** platform.ts AgentPlatformDeps.usable, ownOnly and denied (a clinic's walls on bot use, R3; own-only work, R2/R4; a
   * person's untick from an item, roles-and-access §B-3.7 item 6). */
  usable?: (principal: Principal, botId: string) => boolean;
  ownOnly?: () => boolean;
  denied?: AgentPlatformDeps["denied"];
  /** platform.ts AgentPlatformDeps.granted (a clinic role's grant of an item, SPEC-P34 P4 §3.2), never asked for a room's
   * principal (S34-1). */
  granted?: AgentPlatformDeps["granted"];
  /** The thread is a room's (S34-1): its turns' principals are marked `room`. */
  room?: (threadId: string) => boolean;
  /** platform.ts AgentPlatformDeps.toolCreated (S34-2). */
  toolCreated?: AgentPlatformDeps["toolCreated"];
  /** SPEC-P34 P4 §3.2: the API tool is checked by role (permissions/access-host.ts apiToolRegistered), for S34-1's marks. */
  apiToolRegistered?: (id: string) => boolean;
  /** Who writes agent-platform.db (python-app/index.ts platformWriter). Absent: "here", this server. */
  writer?: PlatformWriter;
  /** While the Python app writes it: the writes this server still makes (python-app/platform-writer.ts). */
  writes?: PlatformWriterClient | null;
  /** While the Python app writes it: the background work, run there on this server's timers (python-app/platform-ticks.ts). */
  ticks?: Pick<PlatformTicks, "tick" | "start">;
  /** While the app writes it: a turn's governed tool call, run there (python-app/platform-mcp.ts). Without it such a
   * call is refused: this server's runtime never runs one then. */
  mcp?: PlatformMcpClient | null;
  /** Told of a write the app did not take. */
  warn?: (line: string) => void;
}

type Role = AccessMapPerson["role"];
const RANK: Record<Role, number> = { member: 0, admin: 1, owner: 2 };
const listableEmail = z.string().trim().toLowerCase().email().max(254);
/** What Settings → Databases' edit keeps from the saved connection when its body leaves them out, and which say where
 * and how its password is sent beside the host, database and login the body always names. */
const DATABASE_KEPT_FIELDS = ["port", "encrypt", "trustServerCertificate"] as const;

export type DirectorySources = Pick<AgentPlatformHostDeps, "teamPeople" | "sessions" | "signIn" | "passwordAccounts" | "personName">;

/** A `@domain` sign-in entry names nobody, so only exact addresses are listed. */
export function peopleDirectory(sources: DirectorySources): { team: boolean; people: AccessMapPerson[] } {
  const roles = new Map<string, Role>();
  const note = (raw: string | undefined, role: Role) => {
    const parsed = listableEmail.safeParse(raw);
    if (!parsed.success) return;
    const known = roles.get(parsed.data);
    if (!known || RANK[role] > RANK[known]) roles.set(parsed.data, role);
  };
  const roster = sources.teamPeople();
  if (roster) {
    for (const { email, role, leftAt } of roster) if (leftAt === undefined) note(email, role);
  } else {
    const allowed = sources.signIn();
    for (const email of allowed.admins) note(email, "admin");
    for (const email of allowed.members) note(email, "member");
    for (const { username, scopes } of sources.passwordAccounts?.() ?? []) note(username, scopes.includes("admin") ? "admin" : "member");
    for (const { email, scopes } of sources.sessions()) note(email, scopes.includes("admin") ? "admin" : "member");
  }
  const people = [...roles].map(([email, role]) => ({ email, role, name: sources.personName?.(email)?.trim() || email }));
  return { team: Boolean(roster), people: people.sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email)) };
}

export function followLeavers(people: Pick<TeamPeople, "everyone" | "onChange"> | null | undefined, left: (email: string) => void): () => void {
  if (!people) return () => {};
  for (const person of people.everyone()) if (person.leftAt !== undefined) left(person.email);
  return people.onChange((email, change) => { if (change === "left") left(email); });
}

export function createAgentPlatformHost(deps: AgentPlatformHostDeps) {
  const writer: PlatformWriter = deps.writer ?? "here";
  const writes = writer === "app" ? deps.writes ?? null : null;
  if (writer === "app" && (!writes || !deps.ticks)) throw new Error("The Python app writes the agent platform's store, but this server was given no way to hand it the writes");
  const addSecret = deps.vault.addSecret?.bind(deps.vault);
  if (writer === "app" && !addSecret) throw new Error("The Python app writes the agent platform's store, but this server's Vault cannot keep a new entry for it");
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  /** A write handed to the app: its failure is told, never thrown into the caller (it may or may not have landed). */
  const handed = (what: string, write: Promise<unknown>) => {
    void write.catch((error: unknown) => warn(`agent platform: the Python app did not take ${what} (${error instanceof Error ? error.message : String(error)})`));
  };
  /** While the app writes the store: what this server saw and kept itself (platform-ledger.ts). */
  const ledger = writer === "app" ? createPlatformLedger(join(deps.dataDir, PLATFORM_LEDGER_FILE)) : null;
  if (ledger?.lost) warn(`agent platform: ${new PlatformLedgerLost(ledger.lost).message}`);
  const secrets = {
    save: (name: string, value: string, moved?: true) => deps.vault.saveSecret({ name, value, source: "settings", bots: [], refOnly: true, ...(moved ? { moved } : {}) }).id,
    // While the app writes the store, an entry is read only for the row it was kept for, as that row is now (H1).
    read: (id: string, owner?: SecretOwner) => (ledger && !sameSecretOwner(ledger.boundTo(id), owner) ? null : deps.vault.secret(id)?.value ?? null),
    remove: (id: string) => { deps.vault.removeSecret(id); },
  };
  /** A new Vault entry, never one saved before, bound to its owner: what this server keeps for the app (H2). */
  const keepFor = (name: string, value: string, owner: SecretOwner, slug?: string, moved?: true) => {
    if (ledger!.lost) throw new PlatformLedgerLost(ledger!.lost);
    const ref = addSecret!({ name: name.slice(0, VAULT_SECRET_NAME_MAX), value, source: "settings", bots: [], refOnly: true, ...(moved ? { moved } : {}) }).id;
    try {
      ledger!.bind(ref, owner, slug);
    } catch (error) {
      // Not bound, so never readable: not kept either.
      deps.vault.removeSecret(ref);
      throw error;
    }
    return ref;
  };
  const ownerAddress = listableEmail.safeParse(deps.platformOwnerEmail);
  const clinic = () => (deps.clinic?.active() ? deps.clinic : null);
  const guarded = () => deps.clinic?.guarded() === true;
  const mapPeople = (): AccessMapPerson[] => clinic()?.directory() ?? peopleDirectory(deps).people;
  const verifiedPeople = () => {
    if (deps.teamPeople() || clinic()) return mapPeople();
    return peopleDirectory({
      teamPeople: () => null, sessions: () => deps.sessions().filter(({ token }) => !token),
      signIn: () => ({ admins: [], members: [] }),
    }).people;
  };
  const people = (): PlatformPerson[] => {
    const own = clinic();
    // A clinic has no "computer's owner" entry: its owner is a person of people.db like everyone else.
    if (own) return own.directory().map(({ email, name, role }) => ({ key: personKey({ id: "", email }), email, name, admin: role !== "member" }));
    const directory = peopleDirectory(deps);
    const listed = directory.people.map(({ email, name, role }) => ({ key: personKey({ id: "", email }), email, name, admin: role !== "member" }));
    return directory.team ? listed : [{ key: "owner", email: null, name: "This computer's owner", admin: true }, ...listed];
  };

  const platform: AgentPlatform = createAgentPlatform({
    database: platformDbPath(deps.dataDir),
    writer,
    ...(writes ? { auditForward: (row: Parameters<PlatformWriterClient["audit"]>[0]) => handed(`a ${row.action} audit row`, writes.audit(row)) } : {}),
    // The running server keeps the search indexes' queue and the housekeeping going by itself.
    background: true,
    bots: { get: (id) => { const bot = deps.bot(id); return bot ? { id: bot.id, name: bot.name, description: bot.description } : null; } },
    knowledge: deps.knowledge,
    // V2 has no governed knowledge spaces (agent-platform/knowledge-spaces.ts), so no library document reaches the platform.
    libraryDocuments: () => [],
    secrets,
    sqlDriver: deps.sqlDriver ?? mssqlDriver,
    ...(deps.dataRules ? { dataRules: { secondApprover: () => deps.dataRules?.secondApprover?.() ?? false, misplaced: (botId: string) => deps.dataRules?.misplaced?.(botId) ?? false,
      restrictedMemory: (botId: string, threadId: string | undefined) => deps.dataRules?.restrictedMemory?.(botId, threadId) ?? false,
      rowScope: (principal: Principal) => deps.dataRules?.rowScope?.(principal) ?? null } } : {}),
    ...(deps.leftTeam ? { leftTeam: deps.leftTeam } : {}),
    recentMessages: (threadId, limit, since) => deps.messagesFor(threadId)
      .filter(({ role, kind, at }) => (role === "user" || role === "bot") && (kind === undefined || kind === "text") && (since === null || at >= since))
      // Masked before it is cut: no part of a held value is left where it crosses the cut.
      .slice(-limit).map(({ role, at, text }) => ({ role, at, text: scrubHeldSecrets(text ?? "").slice(0, 2_000) })),
    ...(deps.usable ? { usable: deps.usable } : {}),
    ...(deps.ownOnly ? { ownOnly: deps.ownOnly } : {}),
    ...(deps.denied ? { denied: deps.denied } : {}),
    ...(deps.granted ? { granted: (principal: Principal, kind: "knowledge-space" | "mapping-set", id: string) => principal.room !== true && deps.granted!(principal, kind, id) } : {}),
    ...(deps.toolCreated ? { toolCreated: deps.toolCreated } : {}),
  });

  const owner = (): Principal => ({ workspaceId: platform.workspaceId, kind: "owner", id: "owner", email: null, admin: true });
  const nobody = (label: string): Principal => ({ workspaceId: platform.workspaceId, kind: "system", id: `system:${label}`, email: null, admin: false });

  function personFor(key: string): Principal {
    const own = clinic();
    if (own) return own.personFor(key, platform.workspaceId);
    const match = people().find((person) => person.key === key);
    if (match?.key === "owner") return owner();
    return { workspaceId: platform.workspaceId, kind: "person", id: key, email: match?.email ?? null, admin: match?.admin ?? false };
  }

  function principalOf(auth: RequestAuth): Principal {
    if (auth.kind === "loopback") return auth.trust === "service" ? nobody("service") : { ...owner(), platformOwner: true };
    const own = clinic();
    const decided = own?.principalOf(auth, platform.workspaceId);
    if (decided) return decided;
    const { session } = auth;
    const admin = auth.scopes.includes("admin");
    const email = session.email?.trim().toLowerCase() || null;
    if (!email && admin && !session.teamRole && !deps.shared()) return owner();
    const platformOwner = admin && !guarded() && ownerAddress.success && email === ownerAddress.data && Boolean(session.membershipAuthority) &&
      !session.token && !session.moveIn;
    const organizationOwner = admin && session.membershipAuthority === "team" && session.teamRole === "owner" && !session.token && !session.moveIn &&
      deps.teamPeople()?.some((person) => person.email.trim().toLowerCase() === email && person.role === "owner" && person.leftAt === undefined);
    return { workspaceId: platform.workspaceId, kind: "person", id: personKey(session), email, admin,
      ...(platformOwner ? { platformOwner: true as const } : {}), ...(organizationOwner ? { organizationOwner: true as const } : {}) };
  }

  function turnPrincipal(turn: TurnIdentity): Principal {
    const person = deps.provenPerson(turn);
    const principal = person ? personFor(person) : deps.shared() ? nobody("unproven") : owner();
    return deps.room?.(turn.threadId) ? { ...principal, room: true } : principal;
  }

  /** S34-1: the person key of the turn's asker when its governed SQL reads a mapping set they hold only through a clinic
   * role's grant, or one that shows a view's rows by department or clinic role, fenced or not (these sets, else every set
   * the bot's grants give them now); null for anyone else and for a room. */
  function roleData(turn: TurnIdentity, mappingSetIds?: readonly string[]): string | null {
    const principal = turnPrincipal(turn);
    if (principal.kind !== "person" || principal.room) return null;
    const grants = mappingSetIds ? null : platform.authorizer.grantsFor(principal, turn.botId);
    const ids = mappingSetIds ?? [...new Set([...(grants?.mappingSets ?? []), ...(grants?.sql?.mappingSetIds ?? [])])];
    return platform.authorizer.throughRole(principal, ids) || platform.sql.showsRowsByPerson(ids) ? principal.id : null;
  }

  /** S34-1: a call of a registered API tool is asked about by the conversation's role-data rule, naming the asker when the
   * tool is theirs (it reads their role's data); null for a tool not registered, which keeps today's rule. */
  function apiToolCall(turn: TurnIdentity, toolId: string): { asker: string | null } | null {
    if (deps.apiToolRegistered?.(toolId) !== true) return null;
    const principal = turnPrincipal(turn);
    const theirs = principal.kind === "person" && !principal.room && deps.denied?.(principal, "api-tool", toolId) !== true;
    return { asker: theirs ? principal.id : null };
  }

  /** The panel's libraries: bots whose Knowledge Base holds documents. */
  const libraries = () => deps.bots().flatMap(({ id, name }) => {
    const documents = deps.knowledge.list(id).length;
    return documents ? [{ botId: id, name, documents }] : [];
  });

  /** As routes/agent-platform.ts and routes/sqlserver-connections.ts decide an administrator. */
  const administers = (auth: RequestAuth) => allows(auth, "data-sources.edit", undefined, () => ownerOrAdmin(auth)) && (auth.kind !== "session" || principalOf(auth).admin);

  const refused = (reason: string): PlatformRefusal => ({ refused: reason });
  const notWriting = refused("this server writes the agent platform's store");
  /** Why no question that needs this server's record is answered: it writes the store, or its record is lost (E). */
  const unanswerable = (): PlatformRefusal | null => (!ledger ? notWriting : ledger.lost ? refused("this server's agent platform record is lost") : null);
  const notAdministering = refused("only an administrator keeps, binds or removes a SQL connection's or task tool's secret");
  const connectorIdOf = (ref: PlatformConnectorRef) => ("connector" in ref ? ref.connector : platform.sql.connectorBySlug(ref.connectorSlug)?.id ?? null);
  const ownerIdOf = (owner: PlatformSecretOwner) => ("tool" in owner ? owner.tool : connectorIdOf(owner));
  /** A saved connection or tool as it is now, as its Vault entry's owner; null when there is none. */
  const ownerNow = (form: PlatformSecretTarget["form"], id: string): SecretOwner | null => {
    if (form === "tool") { const tool = platform.actions.tool(id); return tool ? toolSecretOwner(tool) : null; }
    const connector = platform.sql.connector(id);
    return connector ? sqlSecretOwner(connector) : null;
  };
  const heldRef = (form: PlatformSecretTarget["form"], id: string) => (form === "tool" ? platform.actions.secretRefOf(id) : platform.sql.credentialRefOf(id));

  /** What a request's body describes, read with the route's own schema, its secret fields left out: the name its Vault
   * entry is given and the owner it is bound to. An edit of Settings → Databases keeps what it leaves out from the saved
   * connection, which must then be the one this server kept the password for. */
  function describedBy(target: PlatformSecretTarget, id: string, body: unknown): { name: string; owner: SecretOwner; connection?: { name: string; slug?: string | undefined } } | string {
    if (typeof body !== "object" || body === null || Array.isArray(body)) return "this request's body was not read, or is not an object";
    const rest = Object.fromEntries(Object.entries(body).filter(([key]) => !target.fields.includes(key)));
    if (target.form === "tool") {
      const tool = taskToolInput.safeParse(rest);
      return tool.success ? { name: `Task tool: ${tool.data.name} (${id})`, owner: toolSecretOwner({ id, url: tool.data.url }) } : "the body is not a task tool";
    }
    let input: { name: string; slug?: string | undefined; host: string; port: number; database: string; username: string; encrypt: boolean; trustServerCertificate: boolean } | null;
    if (target.form === "database") {
      const existing = target.owner ? platform.sql.connector(id) : null;
      if (target.owner && !existing) return "no such SQL connection";
      const ref = existing ? platform.sql.credentialRefOf(id) : null;
      if (existing && ref && !sameSecretOwner(ledger!.boundTo(ref), sqlSecretOwner(existing))) return "the saved connection is not the one this server kept its password for";
      // Without a password this server kept for it, the saved row is only what the store's writer says: where and how
      // the new password is sent is then the body's alone (B, DECISIONS 53).
      if (existing && !ref && DATABASE_KEPT_FIELDS.some((field) => rest[field] === undefined)) {
        return "the saved connection holds no password this server kept, so its port, encryption and certificate check must be sent with the new one";
      }
      input = databaseConnectorInput(rest, existing);
    } else {
      const parsed = connectorSaveInput.safeParse(rest);
      input = parsed.success ? parsed.data : null;
    }
    return input ? { name: `SQL Server: ${input.name} (${id})`, owner: sqlSecretOwner({ id, ...input }), connection: input } : "the body is not a SQL connection";
  }

  /** The Settings → Databases name a connection's new entry is recorded under: the one its body gives; else, for a
   * saved connection, the one this server recorded for the entry it holds; else the one its display name makes. */
  const keptName = (id: string, editing: boolean, connection: { name: string; slug?: string | undefined }) => {
    if (connection.slug !== undefined) return connection.slug;
    if (!editing) return connectorSlug(connection.name);
    const held = platform.sql.credentialRefOf(id);
    return held && ledger!.boundTo(held)?.owner === id ? ledger!.nameOf(held) ?? undefined : undefined;
  };

  /** The person asking decided this action and may (actions.ts decide: the person it was asked for, or an
   * administrator): recorded, so a tick may call its webhook. */
  const approvedHere = (auth: RequestAuth, action: string): PlatformRefusal | null => {
    const principal = principalOf(auth);
    const label = principalLabel(principal);
    // One read: who decided it, whose it is and what is approved are never rows of different moments.
    const receipt = platform.actions.asDecided(action);
    if (receipt?.decidedBy !== label) return refused("not an action this person approved");
    if (!principal.admin && receipt.requestedBy !== label) return refused("only the person who asked, or an administrator, decides this action");
    // A shared clinic: an administrator may stop someone else's action, never approve it (routes/agent-platform.ts). Theirs
    // by the id that route goes by and by the name a webhook sends (D).
    if (deps.ownOnly?.() && (receipt.requesterId !== principal.id || receipt.requestedBy !== label)) return refused("in a shared clinic only the person who asked approves their action");
    // Of the action as it is now, its request and tool (C): a later change of either is never sent. No terms: the row's two
    // accounts of who asked disagree.
    if (!receipt.terms || !ledger!.approve(action, { by: label, ...receipt.terms })) return refused("this action is not the one that was approved");
    return null;
  };
  /** Actions whose webhook is being called now: one call at a time. */
  const delivering = new Set<string>();

  /** A workflow run as this server saw it start (the internal MCP route's start_workflow, while the app writes the
   * store): who it is for, its orchestrator and the versions pinned for it, computed here as `engine.start` pins them.
   * A tick runs its steps under these alone (M2). The refusal, or null once recorded. */
  function witnessRun(runId: string, principal: Principal, orchestratorId: string, agentIds: readonly string[]): string | null {
    const closed = unanswerable();
    if (closed || !ledger) return (closed ?? notWriting).refused;
    const orchestrator = platform.authorizer.grantsFor(principal, orchestratorId);
    if (!orchestrator?.delegates.length) return "This orchestrator may not delegate for this person.";
    const pinned: Record<string, number> = { [orchestratorId]: orchestrator.version };
    for (const agentId of agentIds) {
      const grants = orchestrator.delegates.includes(agentId) ? platform.authorizer.grantsFor(principal, agentId) : null;
      if (!grants) return `This person may not use ${agentId} through this orchestrator.`;
      pinned[agentId] = grants.version;
    }
    ledger.witnessRun(runId, { principal, orchestrator: orchestratorId, pinned });
    return null;
  }

  /** The internal MCP route's call while the app writes the store, after the route's own checks: run in the app. A
   * workflow it starts is recorded here first (witnessRun), under an id this server names and the app must give it, so
   * no tick meets the run before the record; when the app did not start it, the record is forgotten, and no step of a
   * run under that id runs. A start this server would refuse is answered here and never forwarded. */
  const forwardTool: PlatformToolForward = async (turn, principal, method, params) => {
    if (!deps.mcp) return { failed: 503, error: PYTHON_APP_UNAVAILABLE };
    let run: string | undefined;
    if (method === "tools/call" && (params as { name?: unknown } | null | undefined)?.name === "start_workflow") {
      const agents = workflowCallAgents(params);
      const id = `run_${randomUUID()}`;
      const refusal = agents ? witnessRun(id, principal, turn.botId, agents) : START_WORKFLOW_SHAPE;
      if (refusal !== null) {
        platform.audit.record({ actor: principal, action: "workflow.start", targetKind: "bot", targetId: turn.botId, outcome: "denied", detail: { reason: refusal } });
        return { result: { content: [{ type: "text", text: scrubHeldSecrets(refusal) }], isError: true } };
      }
      run = id;
    }
    const answered = await deps.mcp.call({ turn, principal, method, params, ...(run ? { run } : {}) });
    if (run && ("failed" in answered ? answered.unstarted : (answered.result as { isError?: boolean }).isError)) {
      ledger!.forgetRun(run);
    }
    return answered;
  };

  /** What the Python app asks while it writes the store (python-app/host.ts `/v1/platform-*`): the principal, the
   * policy, the connection and what was approved are this server's, read now or seen here; the app only names what its
   * request is about. */
  const hostSources: PlatformHostSources = {
    writer,
    async sqlRun(asker, ask) {
      if ("run" in ask) {
        if (asker.kind !== "tick") return { refused: "only a tick runs a workflow step" };
        const witnessed = ledger?.run(ask.run);
        if (!witnessed) return { refused: "this server did not see this run start" };
        const step = platform.engine.runningSqlStep(ask.run, ask.step, witnessed);
        if ("refused" in step) return { refused: step.refused };
        if (!Object.hasOwn(witnessed.pinned, step.agentId)) return { refused: "this step's agent is not one of the run this server saw start" };
        const { principal, input, grants } = step;
        if (!grants.sql) return { refused: "this step's agent may not run SQL queries for this person" };
        const parameters = input.parameters && typeof input.parameters === "object" && !Array.isArray(input.parameters) ? input.parameters as Record<string, unknown> : undefined;
        return platform.sql.execute(principal, grants.sql, {
          ...(typeof input.sql === "string" ? { sql: input.sql } : {}), ...(typeof input.template_id === "string" ? { templateId: input.template_id } : {}),
          ...(parameters ? { parameters } : {}),
        });
      }
      if (asker.kind !== "request") return { refused: "a tick names a workflow step" };
      if (deps.dataRules?.panelRefusal?.(asker.auth, ask.bot)) return { refused: "the department rule keeps this bot's data from this person" };
      const principal = principalOf(asker.auth);
      const grants = platform.authorizer.grantsFor(principal, ask.bot);
      if (!grants?.sql) return { refused: "this bot may not answer data questions for this person" };
      return platform.sql.execute(principal, grants.sql, ask.request);
    },
    async connector(auth, ref, op) {
      if (!administers(auth)) return { refused: "only an administrator checks a SQL connection" };
      const id = connectorIdOf(ref);
      if (!id) return { refused: "no such SQL connection" };
      return platform.sql.checkOnly(id, op);
    },
    // A webhook is called for an action someone was seen here to approve, and never again once delivered (M2).
    async deliver(asker, action) {
      const closed = unanswerable();
      if (closed || !ledger) return closed ?? notWriting;
      if (asker.kind === "request") {
        const no = approvedHere(asker.auth, action);
        if (no) return no;
      }
      const approved = ledger.approval(action);
      if (!approved) return refused("this server saw nobody approve this action");
      const seen = ledger.delivery(action);
      if (seen.status !== undefined) return { status: seen.status };
      if (seen.attempts >= DELIVERY_ATTEMPTS_MAX) return { error: "This action's webhook was tried as many times as it is." };
      if (delivering.has(action)) return { error: "This action's webhook is being called." };
      const terms = platform.actions.approvalTerms(action);
      if (terms?.tool !== approved.tool || terms.request !== approved.request) return refused("this action is not the one that was approved");
      delivering.add(action);
      try {
        ledger.attempted(action);
        const outcome = await platform.actions.deliverExecuting(action, approved);
        if ("status" in outcome) ledger.delivered(action, outcome.status);
        if (!("heldField" in outcome)) return outcome;
        // Refused for a held secret, as final as `execute` makes it: every try used up, so no later question sends it.
        while (ledger.delivery(action).attempts < DELIVERY_ATTEMPTS_MAX) ledger.attempted(action);
        return { error: outcome.error };
      } finally {
        delivering.delete(action);
      }
    },
    async approveAction(auth, action) {
      const closed = unanswerable();
      if (closed) return closed;
      return approvedHere(auth, action) ?? {};
    },
    // Each only for an administrator, as every route that keeps a secret is (A).
    keepSecret(auth, target, _field, value, body, owner) {
      const closed = unanswerable();
      if (closed) return closed;
      if (!administers(auth)) return notAdministering;
      const id = target.owner ? ownerIdOf(target.owner) : owner;
      if (!id || (target.owner && !ownerNow(target.form, id))) return refused("no such SQL connection or task tool");
      if (!target.owner && ownerNow(target.form, id)) return refused("a new connection or tool needs an id of its own");
      const described = describedBy(target, id, body);
      if (typeof described === "string") return refused(described);
      if (onlySpacesAndQuotes(value)) return refused(userError("serverError.vault.onlySpacesAndQuotes").error);
      return { ref: keepFor(described.name, value, described.owner, described.connection && keptName(id, Boolean(target.owner), described.connection)) };
    },
    rebindSecret(auth, target, body) {
      const closed = unanswerable();
      if (closed || !ledger) return closed ?? notWriting;
      if (!administers(auth)) return notAdministering;
      const id = target.owner ? ownerIdOf(target.owner) : null;
      const now = id ? ownerNow(target.form, id) : null;
      if (!id || !now) return refused("no such SQL connection or task tool");
      const ref = heldRef(target.form, id);
      if (!ref) return {};
      if (!sameSecretOwner(ledger.boundTo(ref), now)) return refused("the saved connection or tool is not the one this server kept its secret for");
      // Which connection a Settings → Databases name is, the store says: the kept password moves only under the name it
      // was kept for.
      if (target.form === "database" && target.owner && "connectorSlug" in target.owner && ledger.nameOf(ref) !== target.owner.connectorSlug) {
        return refused("this server kept the connection's password under another name, so send the password again");
      }
      const described = describedBy(target, id, body);
      if (typeof described === "string") return refused(described);
      ledger.bind(ref, described.owner, described.connection?.slug);
      return {};
    },
    // As saveConnector and removeConnector: the entry of this connection, kept here for it, and for a DELETE only
    // while nothing uses the connection (M3).
    removeSecret(auth, connection, ref, why) {
      const closed = unanswerable();
      if (closed || !ledger) return closed ?? notWriting;
      if (!administers(auth)) return notAdministering;
      const id = connectorIdOf(connection);
      if (!id || platform.sql.credentialRefOf(id) !== ref) return refused("not the secret this request's connection holds");
      if (ledger.boundTo(ref)?.owner !== id) return refused("not a secret this server kept for this connection");
      if (why === "unused") {
        const used = platform.sql.connectorUsage(id);
        if (used.mappingSets || used.snapshots || used.bots.length) return refused("this connection is used, so its password stays");
      }
      secrets.remove(ref);
      ledger.unbind(ref);
      return {};
    },
    // What a request kept and no row holds once it ended (a write that failed, or one the app never made) (F).
    releaseKept(refs) {
      if (!ledger || ledger.lost) return;
      for (const ref of refs) {
        if (platform.sql.credentialHeld(ref) || platform.actions.secretHeld(ref)) continue;
        secrets.remove(ref);
        ledger.unbind(ref);
      }
    },
  };

  return {
    platform,
    principalOf,
    writer,
    hostSources,
    /** What this server records while the app writes the store; null while it writes it. */
    ledger,
    witnessRun,
    /** How the old SQL Server connections file moves while the app writes the store (data/sqlserver.ts); null while
     * this server writes it. */
    connectorWrites: writes ? {
      keep: (connector: string, input: Record<string, unknown>, password: string) => {
        const parsed = connectorSaveInput.safeParse(input);
        if (!parsed.success) throw new Error("This connection cannot be saved, so its password is not kept.");
        const slug = parsed.data.slug ?? connectorSlug(parsed.data.name);
        return keepFor(`SQL Server: ${parsed.data.name} (${connector})`, password, sqlSecretOwner({ id: connector, ...parsed.data }), slug, true);
      },
      // Not while a saved connection holds it: the app may have saved it though its answer did not arrive (M1).
      letGo: (ref: string) => {
        if (platform.sql.credentialHeld(ref)) return;
        secrets.remove(ref);
        ledger!.unbind(ref);
      },
      save: writes.saveConnector,
      ready: writes.whenReady,
    } satisfies SqlServerConnectorWrites : null,
    /** Finish what a restart interrupted: here, or (while the app writes the store) in the app, on its start tick. */
    start() {
      if (writer === "here") platform.start();
      else deps.ticks!.start();
    },
    /** A deleted bot and what the platform kept for it (platform.ts forgetBot). */
    forgetBot(botId: string) {
      if (writer === "here") platform.forgetBot(botId, "system:bot-deleted");
      else handed("a deleted bot", writes!.forgetBot(botId));
    },
    /** held-stored.ts: here only; while the app writes the store it is not done (the app holds no value). */
    purgeHeldStored: (holds: (value: unknown) => boolean) => writer === "here" ? platform.purgeHeldStored(holds) : Promise.resolve(),
    /** The hourly sweep of expired memory. */
    memorySweep() {
      if (writer === "here") platform.memory.sweep();
      else handed("the memory sweep", deps.ticks!.tick("memory-sweep"));
    },
    /** The audit's retention (audit.ts prune). */
    auditPrune(retentionDays: number) {
      if (writer === "here") platform.audit.prune(retentionDays);
      else handed("the audit prune", deps.ticks!.tick("audit-prune", { days: retentionDays }));
    },
    /** Slice 5d: what the Python app's platform reads ask of this server, from the same code these routes run. */
    pythonReads: (migration: NonNullable<PlatformReadDeps["migration"]>) => createPlatformReads({
      platform, principalOf, bots: deps.bots, people, mapPeople, libraries, migration,
      ...(deps.usable ? { usable: deps.usable } : {}),
      ...(deps.ownOnly ? { ownOnly: deps.ownOnly } : {}),
      ...(deps.denied ? { denied: deps.denied } : {}),
      ...(deps.granted ? { granted: deps.granted } : {}),
    }),
    sqlAgentDraft(auth: RequestAuth) {
      const actor = principalOf(auth);
      if (!actor.admin || (auth.kind === "session" && deps.sessionLive?.(auth.session.id) === false) ||
        !sqlAgentTemplateAvailable(platform.builderPolicy.view(actor))) return null;
      const config = defaultCapabilityConfig("analytics");
      config.capabilities.conversationMemory.enabled = false;
      const note = "Created from the SQL Agent template";
      if (writer === "app") return (botId: string) => handed("a SQL Agent draft", writes!.sqlAgentDraft({ bot: botId, config, actor, note }));
      return (botId: string) => platform.db.transaction(() => {
        platform.registry.saveDraft(botId, config, actor, note, null);
      });
    },
    turnPrincipal,
    roleData,
    apiToolCall,
    /** S34-3: a mapping set whose connection's tier is finance or restricted (the guard rails' GuardWorld.locked). */
    lockedMappingSet(id: string): boolean {
      const set = platform.sql.mappingSet(id);
      const tier = set ? platform.sql.connector(set.connectorId)?.tier : undefined;
      return tier !== undefined && LOCKED_TIERS.has(tier);
    },
    mapPeople,
    groupManagerRoutes: createGroupManagerRoutes({
      platform, principalOf, verifiedPeople, sessionLive: (id) => deps.sessionLive?.(id) ?? false, off: guarded,
    }),
    personLeft: (email: string) => {
      if (writer === "here") platform.teams.removeEverywhere(email, nobody("member-left"));
      else handed("a person who left", writes!.personLeft(email, nobody("member-left")));
    },
    routes: createAgentPlatformRoutes({
      platform, principalOf, people,
      ...(deps.sessionLive ? { sessionLive: deps.sessionLive } : {}),
      ...(deps.dataRules?.panelRefusal ? { dataRefusal: deps.dataRules.panelRefusal } : {}),
      ...(deps.ownOnly ? { ownOnly: deps.ownOnly } : {}),
      bots: () => deps.bots().filter(({ defaultBot }) => !defaultBot).map(({ id, name, description, hidden }) => ({ id, name, description, ...(hidden ? { hidden } : {}) })),
      libraries,
      currentAudience: (botId) => {
        const bot = deps.bot(botId);
        if (bot?.access) {
          return { everyone: bot.access.everyone !== "none", people: Object.entries(bot.access.people).filter(([entry, level]) => level !== "view" && !entry.startsWith("@")).map(([entry]) => entry) };
        }
        const visibility = bot?.visibility;
        if (visibility && typeof visibility === "object" && "people" in visibility && Array.isArray(visibility.people)) {
          return { everyone: false, people: (visibility.people as string[]).filter((entry) => !entry.startsWith("@")) };
        }
        return { everyone: visibility !== "admins", people: [] };
      },
    }),
    internalRoute: createPlatformInternalRoute({ runtime: platform.runtime, principal: turnPrincipal, ...(deps.dataRules?.platformTools ? { dataRule: deps.dataRules.platformTools } : {}),
      ...(writer === "app" ? { forward: forwardTool } : {}) }),
  };
}

export type AgentPlatformHost = ReturnType<typeof createAgentPlatformHost>;

// The declared route table (SPEC §B-3.6, §B-4 tests 21, 22, 22b, §D-4 T4): today's CLIENT_ALLOW is its client rows,
// rule for rule, and request-auth's CLIENT_ALLOW is those very rows; every declaration names a catalog key; no
// conversation-content route elevates; and the samples no entry declares, which fall to the default key, only get fewer.
import { describe, expect, it } from "vitest";

import { CLIENT_ALLOW } from "../request-auth.ts";
import { CONTEXTS } from "../testing/permissions-legacy/actors.ts";
import { routeSamples, SCAN_MISSES } from "../testing/permissions-legacy/route-samples.ts";
import { CLIENT_ALLOW as FROZEN_CLIENT_ALLOW } from "../testing/permissions-legacy/scope.ts";
import { permission } from "./catalog.ts";
import { ROUTE_ACCESS, routeAccess } from "./routes.ts";

/** T4: the samples that fall to DEFAULT_ROUTE_PERMISSION in some context. Lower it as routes are declared; 0 at step 6.
 * Step 5d's four department request paths (G4, decision 9) brought their HEAD and OPTIONS samples: 2651 + 8. Step 6's
 * eight editor paths brought theirs too (2659 + 16); then every remaining route was declared (0). */
const UNDECLARED_SAMPLES = 0;
/** The auth matrix's probe of the default itself: no route serves it, and it must stay undeclared. */
const DEFAULT_PROBE = "GET /api/no-such-route";

const rows = (rules: ReadonlyArray<{ methods: readonly string[]; path: RegExp; feature?: string }>) =>
  rules.map((rule) => ({ methods: rule.methods, source: rule.path.source, flags: rule.path.flags, feature: rule.feature }));
const PERSON = `u_${"a".repeat(16)}`;

describe("ROUTE_ACCESS", () => {
  it("holds today's CLIENT_ALLOW as its client rows, rule for rule, and request-auth's CLIENT_ALLOW is them (test 22)", () => {
    const client = ROUTE_ACCESS.filter((rule) => rule.client);
    expect(rows(client.slice(0, FROZEN_CLIENT_ALLOW.length))).toEqual(rows(FROZEN_CLIENT_ALLOW));
    // After today's rows, only the client rows a decision added: G4's department requests (decision 9), then the editor's
    // routes (PLAN C5, §B-3.11 A1 to A12: no such route today), each answering by its own permission.
    expect(client.slice(FROZEN_CLIENT_ALLOW.length).map((rule) => `${rule.methods.join(",")} ${rule.path.source} ${rule.need}`)).toEqual([
      "GET ^\\/api\\/access\\/requests$ departments.edit", "DELETE ^\\/api\\/access\\/requests\\/[\\w-]+$ departments.edit",
      "POST ^\\/api\\/access\\/requests\\/[\\w-]+\\/(?:approve|deny)$ departments.approve",
      "GET ^\\/api\\/access\\/(?:catalog|me)$ self",
      // SPEC-P6 D: the approval hand-over's routes; the handler weighs who may do what.
      "GET,POST ^\\/api\\/access\\/delegations$ self", "PUT ^\\/api\\/access\\/delegations\\/limit$ self",
      "POST ^\\/api\\/access\\/delegations\\/dl_[\\w-]{16}\\/revoke$ self",
      // SPEC-P34 P4 §3.3: the API tools checked by role, before the roles' rows (§2).
      "GET ^\\/api\\/access\\/api-tools$ access.view", "PUT,DELETE ^\\/api\\/access\\/api-tools\\/[^/]{5,400}$ data-sources.edit",
      "POST ^\\/api\\/access\\/roles\\/import$ access.create",
      "GET ^\\/api\\/access\\/(?:roles(?:\\/[\\w-]+(?:\\/(?:people|history))?)?|people\\/u_[\\w-]{16})$ access.view",
      "PATCH ^\\/api\\/access\\/(?:roles\\/[\\w-]+|people\\/u_[\\w-]{16})$ access.edit",
      "POST ^\\/api\\/access\\/people\\/bulk$ access.edit",
      "POST ^\\/api\\/access\\/roles$ access.create",
      "DELETE ^\\/api\\/access\\/roles\\/[\\w-]+$ access.delete",
      // A Knowledge Base document of any kind, uploaded as a PDF is.
      "POST ^\\/api\\/bots\\/[\\w-]+\\/knowledge\\/document$ bots.view",
    ]);
    expect(CLIENT_ALLOW.length).toBe(client.length);
    CLIENT_ALLOW.forEach((rule, index) => expect(rule, rule.path.source).toBe(client[index]));
  });

  it("names a catalog key, or self, in every need, full and tool (test 22)", () => {
    const named = ROUTE_ACCESS.flatMap((rule) => [rule.need, rule.full, rule.tool]).filter((key) => typeof key === "string");
    expect(named.filter((key) => key !== "self" && permission(key) === null)).toEqual([]);
  });

  it("never elevates a conversation-content route, and marks every route serving one content (test 22b)", () => {
    expect(ROUTE_ACCESS.filter((rule) => rule.content && rule.full).map((rule) => rule.path.source)).toEqual([]);
    const content = [
      ["GET", "/api/events"], ["GET", "/api/search"], ["GET", "/api/threads/x0/messages"], ["GET", "/api/threads/x0/messages/x0/image"],
      ["GET", "/api/threads/x0/messages/x0/tool"], ["GET", "/api/threads/x0/messages/x0/app"], ["GET", "/api/threads/x0/export"],
      ["GET", "/api/threads/x0/evidence"], ["GET", "/api/threads/x0/messages/x0/file"], ["POST", "/api/attachments"],
      ["GET", "/api/attachments/x0.y"], ["DELETE", "/api/attachments/x0.y"], ["POST", "/api/files"], ["GET", "/api/bots/x0/memory/mine"],
      ["GET", "/api/bots/x0/memory/mine/file"], ["GET", "/api/published-apps"], ["POST", "/api/published-apps/delete"],
    ] as const;
    const entries = new Set(content.map(([method, path]) => routeAccess(method, path, {})));
    expect([...entries].filter((entry) => !entry?.content)).toEqual([]);
    expect(entries).toEqual(new Set(ROUTE_ACCESS.filter((rule) => rule.content)));
  });

  it("marks no admin route content: the gate lets a non-admin through such a row with only the client scope (S-4)", () => {
    expect(ROUTE_ACCESS.filter((rule) => rule.content && !rule.client).map((rule) => rule.path.source)).toEqual([]);
  });

  it("declares `full` on the client routes whose handler weighs the admin scope (§B-3.6)", () => {
    for (const [method, path, full] of [
      ["GET", "/api/notifications", "activity.view"],
      ["GET", "/api/teams/people", "departments.view"],
      ["PUT", "/api/teams/Front%20Desk/people", "departments.edit"],
      ["GET", "/api/people", "people.create"],
      ["PATCH", `/api/people/${PERSON}`, "people.edit"],
      ["POST", `/api/people/${PERSON}/password-reset`, "people.edit"],
      ["PATCH", "/api/bots/x0", "bots.edit"],
      ["PATCH", "/api/bots/x0/profile", "bots.edit"],
      ["POST", "/api/bots", "bots.create"],
      ["DELETE", "/api/bots/x0", "bots.delete"],
      ["GET", "/api/bots/x0/knowledge", "knowledge.edit"],
      ["POST", "/api/bots/x0/setup-request", "bots.approve"],
      ["PATCH", "/api/bots/x0/tasks/x0", "bots.edit"],
      ["GET", "/api/config", "settings-server.view"],
      ["POST", "/api/routines", "routines.create"],
      ["POST", "/api/routines/x0/run", "routines.use"],
      ["GET", "/api/today", "settings-ai.view"],
      ["GET", "/api/bots/x0/bot-api", "webhooks.edit"],
    ] as const) {
      const entry = routeAccess(method, path, {});
      expect([method, path, entry?.client, entry?.full]).toEqual([method, path, true, full]);
    }
  });

  it("declares the admin routes the scan misses: the Access Map, the platform audit and group managers, backups", () => {
    for (const [method, path, need] of [
      ["GET", "/api/agent-platform/access-map", "access-map.view"],
      ["POST", "/api/agent-platform/access-map/apply", "access-map.edit"],
      ["PUT", "/api/agent-platform/access-map/layout", "access-map.edit"],
      ["GET", "/api/agent-platform/group-managers/x0", "access-map.view"],
      ["PUT", "/api/agent-platform/group-managers/x0", "access-map.edit"],
      ["GET", "/api/agent-platform/audit", "activity.view"],
      ["GET", "/api/agent-platform/overview", "settings-builder.view"],
      // The owner's (the handler asks ownerAuthority): admin-only at the gate, as today, and never granted (step 5a).
      ["GET", "/api/workspace-backup/status", "system.unlisted"],
      ["POST", "/api/workspace-backup/export", "system.unlisted"],
    ] as const) {
      const entry = routeAccess(method, path, {});
      expect([method, path, entry?.client, entry?.need]).toEqual([method, path, undefined, need]);
    }
    expect(SCAN_MISSES.filter(({ method, path }) => !routeAccess(method, path, {})).map(({ method, path }) => `${method} ${path}`)).toEqual([]);
  });

  it("declares every other admin route by its area (§A-3.3), at scope `all`", () => {
    for (const [method, path, need, features] of [
      ["PATCH", "/api/config", "settings-server.edit"],
      ["PUT", "/api/config", "settings-server.edit"],
      ["GET", "/api/instances/x0.y/auth/status", "settings-ai.view"],
      ["POST", "/api/bot-defaults/avatar", "settings-ai.edit"],
      ["POST", "/api/bot-defaults/skills/preview", "settings-bots.edit"],
      ["POST", "/api/mcp/servers", "settings-connections.edit"],
      ["POST", "/api/team-computers/x0/provision", "settings-desktops.edit"],
      ["GET", "/api/shared-computers", "settings-desktops.view", {}],
      ["POST", "/api/cloud-send/lease", "settings-data.edit"],
      ["POST", "/api/data-room/sync", "data-sources.edit"],
      ["POST", "/api/auth/pairing", "settings-devices.create"],
      ["DELETE", "/api/auth/sessions/x0", "settings-devices.delete"],
      ["GET", "/api/decisions.csv", "activity.export"],
      ["GET", "/api/clinic/conversations", "activity.view"],
      ["GET", "/api/bots/x0/activity", "activity.view"],
      ["GET", "/api/computers/usage", "activity.view"],
      ["POST", "/api/webhooks", "webhooks.create"],
      ["POST", "/api/webhooks/x0/rotate", "webhooks.edit"],
      ["DELETE", "/api/app-triggers/x0", "webhooks.delete"],
      ["DELETE", "/api/groups/x0", "rooms.delete"],
      ["PATCH", "/api/groups/x0/setup", "rooms.edit"],
      ["POST", "/api/sidebar-sections", "departments.create"],
      ["DELETE", "/api/sidebar-sections", "departments.delete"],
      ["GET", "/api/routines/wake", "routines.view"],
      ["GET", "/api/bots/x0/soul", "bot-tools.view"],
      ["POST", "/api/bots/x0/computer/exec", "bot-tools.edit"],
      ["POST", "/api/team-memory", "bot-tools.edit"],
      ["GET", "/api/agent-platform/me/managed-groups/x0/members", "access-map.view"],
    ] as const) {
      const entry = routeAccess(method, path, features ?? { sharedComputers: true });
      expect([method, path, entry?.client, entry?.need]).toEqual([method, path, undefined, need]);
    }
  });

  it("declares the served routes whose guard is a constant, which the scan misses, by their §A-3.3 area", () => {
    for (const [method, path, need] of [
      ["GET", "/api/usage/traces/t0", "activity.view"],
      ["POST", "/api/sqlserver-connections", "data-sources.create"],
      ["PUT", "/api/sqlserver-connections/x0", "data-sources.edit"],
      ["DELETE", "/api/sqlserver-connections/x0", "data-sources.delete"],
      ["POST", "/api/sqlserver-connections/x0/checks", "data-sources.edit"],
      ["POST", "/api/sqlserver-connections/x0/disable", "data-sources.edit"],
      ["GET", "/api/usb-phones", "settings-desktops.view"],
      // a USB phone's screen and a desktop's viewer hand out control, whatever the method
      ["GET", "/api/usb-phones/x0/stream", "settings-desktops.edit"],
      ["GET", "/api/desktop-viewer/local/shared", "settings-desktops.edit"],
      ["GET", "/api/x/status", "settings-connections.view"],
      ["PUT", "/api/team/connection-scopes", "settings-connections.edit"],
      ["GET", "/api/places/elsewhere", "settings-server.view"],
      ["PUT", "/api/places/elsewhere", "settings-server.edit"],
      ["PUT", "/api/workspace/banner", "settings-server.edit"],
      ["DELETE", "/api/workspace/banner", "settings-server.edit"],
      ["GET", "/api/clinic/support-notices", "people.view"],
      ["POST", "/api/clinic/support-notices/seen", "people.view"],
      // the webhook's live credential, as rotating it hands out: never the list's webhooks.view
      ["GET", "/api/webhooks/x0/address", "webhooks.edit"],
      ["GET", "/api/webhooks/x0", "webhooks.view"],
    ] as const) {
      const entry = routeAccess(method, path, {});
      expect([method, path, entry?.client, entry?.need]).toEqual([method, path, undefined, need]);
    }
    expect(routeAccess("GET", "/api/workspace/banner", {})?.client).toBe(true);
  });

  it("declares §A-3.3's tool on the turn calls the scan misses, or null and why", () => {
    for (const [path, tool] of [
      ["/api/internal/knowledge/search", "bots.use"], ["/api/internal/knowledge/base", "bots.use"],
      ["/api/internal/platform/mcp", "clinic-data.use"], ["/api/internal/data/mcp", "clinic-data.use"],
      ["/api/internal/documents/create", "documents.create"], ["/api/internal/apps/publish", "documents.create"],
      ["/api/internal/pages/publish", "documents.create"], ["/api/internal/pages/unpublish", "documents.create"],
      ["/api/internal/mcp-servers", null], ["/api/internal/research/x0", null], ["/api/internal/x/x0", null],
      ["/api/internal/people/message", null], ["/api/internal/notifications", null], ["/api/internal/notifications/read", null],
      ["/api/internal/email/mcp", null], ["/api/internal/engine-limits", null], ["/api/internal/helpers/decide", null],
      ["/api/internal/helpers/extract", null], ["/api/internal/meetings/join", null], ["/api/internal/waits", null],
      ["/api/internal/waits/cancel", null], ["/api/internal/devs/report", null], ["/api/internal/box-probe", null],
      ["/api/internal/cloud-computer/reset", null], ["/api/internal/computer/journal", null], ["/api/internal/device/mcp", null],
      ["/api/internal/lent/mcp/x0", null], ["/api/internal/mcp-http/x0", null],
    ] as const) {
      const entry = routeAccess("POST", path, {});
      expect([path, entry?.tool, entry?.need, entry?.tool === null ? Boolean(entry.why) : true]).toEqual([path, tool, "system.unlisted", true]);
    }
  });

  it("keeps Admin's fixed key where no handler serves the method, before the gate, and on a thread's raw events (S-1)", () => {
    for (const [method, path] of [
      ["HEAD", "/api/bots"], ["OPTIONS", "/api/people"], ["HEAD", "/api/access/me"],
      ["GET", "/api/notifications/read-all"], ["PATCH", "/api/me"], ["POST", "/api/inbox/count"], ["GET", "/api/auth/pair"],
      ["POST", "/api/features/notes"], ["GET", "/api/threads/x0/events"], ["POST", "/api/threads/x0/evidence"],
    ] as const) {
      const entry = routeAccess(method, path, {});
      expect([method, path, entry?.client, entry?.need]).toEqual([method, path, undefined, "system.unlisted"]);
    }
  });

  it("T4: leaves no more samples to the default key than its pinned number, and declares a tool on every internal one", () => {
    const samples = routeSamples();
    const undeclared = samples.filter(({ method, path }) => CONTEXTS.some(({ features }) => !routeAccess(method, path, features)))
      .map(({ method, path }) => `${method} ${path}`).filter((sample) => sample !== DEFAULT_PROBE);
    expect(undeclared.length).toBeLessThanOrEqual(UNDECLARED_SAMPLES);
    expect(undeclared).toEqual([]);
    expect(routeAccess("GET", "/api/no-such-route", {})).toBeNull();
    const internal = samples.filter(({ path }) => path.startsWith("/api/internal/")).map(({ method, path }) => routeAccess(method, path, {}));
    expect(internal.filter((entry) => entry && entry.tool === undefined)).toEqual([]);
    expect(internal.filter((entry) => entry && entry.tool === null && !entry.why)).toEqual([]);
    for (const [path, tool] of [["/api/internal/post-to-thread", "bots.use"], ["/api/internal/post-to-room", "rooms.use"], ["/api/internal/create-bot", "bots.create"],
      ["/api/internal/attach-file", "documents.create"], ["/api/internal/session-read", null], ["/api/internal/vm-exec", null]] as const) {
      expect([path, routeAccess("POST", path, {})?.tool, routeAccess("POST", path, {})?.need]).toEqual([path, tool, "system.unlisted"]);
    }
  });
});

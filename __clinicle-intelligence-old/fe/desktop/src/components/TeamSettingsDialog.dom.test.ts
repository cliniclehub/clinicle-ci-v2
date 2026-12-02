// @vitest-environment happy-dom
// A department's settings on a clinic server: the approval levels offered for all its bots stop at what the viewer may
// set (people-host.ts approvalCap), as a single bot's Permissions do: never Full above the clinic's ceiling.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { seedViewer } from "@/lib/viewer";

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const state = { ...original.initialState, bots: [{ id: "n1", name: "Nurse", section: "Nursing", threadId: "t1", tasks: [] }] };
  return { ...original, useStore: () => ({ state, dispatch: vi.fn() }) };
});

const { TeamSettingsDialog } = await import("./TeamSettingsDialog");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const sessionAs = (role: "owner" | "admin" | "staff", heads: string[], approvalCeiling: "edits" | "auto" | "full") => ({
  kind: "session" as const, id: "s", label: "", scopes: role === "staff" ? ["client"] : ["admin", "client"], expiresAt: 0,
  person: { id: "u_me", email: "me@clinic.test", name: "Me", role, heads, departments: heads },
  clinic: { shared: true, approvalDefault: "ask" as const, approvalCeiling, ownerSet: true },
});

let root: Root;
beforeEach(() => {
  setLocale("en");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

const offered = async (session: ReturnType<typeof sessionAs> | { kind: "loopback" }) => {
  seedViewer(session as never);
  await act(async () => root.render(createElement(TeamSettingsDialog, { team: "Nursing", onClose: () => {} })));
  return document.querySelectorAll('input[name="team-approval"]').length;
};

it("offers an admin the levels up to the clinic's ceiling, never Full above it", async () => {
  expect(await offered(sessionAs("admin", [], "auto"))).toBe(3);
  expect(await offered(sessionAs("admin", [], "edits"))).toBe(2);
  expect(await offered(sessionAs("owner", [], "full"))).toBe(4);
});

it("offers the department's head up to Auto at most, and this computer's owner every level as before", async () => {
  expect(await offered(sessionAs("staff", ["Nursing"], "full"))).toBe(3);
  expect(await offered(sessionAs("staff", ["Nursing"], "edits"))).toBe(2);
  expect(await offered({ kind: "loopback" })).toBe(4);
});

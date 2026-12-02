// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { groupManagersPath, MANAGED_GROUPS_PATH, managedGroupMembersPath, type ManagedGroupRoster } from "../../../../be/ai/shared/group-managers";
import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { GroupManagersEditor, ManagedGroupsButton } from "./ScopedGroups";

const api = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ current: { kind: "local" } as import("@/lib/viewer").Viewer }));
vi.mock("@/lib/viewer", async (original) => ({ ...await original<typeof import("@/lib/viewer")>(), useViewer: () => viewer.current }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api }));

const teamId = "team_doctors";
const manager = "dana@clinic.test";
const member = "rami@clinic.test";
const doctors: ManagedGroupRoster = { id: teamId, name: "Doctors", members: [manager, member], managers: [manager] };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setLocale("en");
  api.mockReset();
  viewer.current = { kind: "other", admin: false };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
});

function button(label: string, within: ParentNode = document.body) {
  return [...within.querySelectorAll("button")].find((candidate) => candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label);
}

async function click(candidate: HTMLButtonElement | undefined) {
  expect(candidate).toBeDefined();
  await act(() => candidate!.click());
}

describe("group manager controls", () => {
  it("shows the roster-only entry for assignments and protects managers in the roster", async () => {
    api.mockResolvedValue({ rosters: [doctors] });
    await act(() => root.render(createElement(ManagedGroupsButton)));
    await click(button("Managed access groups"));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Doctors");
    expect(dialog.textContent).toContain(manager);
    expect(dialog.textContent).not.toContain("Assign manager");
    expect(button(`Remove ${manager}`, dialog)).toBeUndefined();
    expect(dialog.querySelector('input[type="email"]')).toBeTruthy();
    api.mockResolvedValueOnce({ ...doctors, members: [manager] });
    await click(button(`Remove ${member}`, dialog));
    expect(api).toHaveBeenLastCalledWith(managedGroupMembersPath(teamId), { method: "PUT", body: JSON.stringify({ email: member, member: false }) });
    expect(dialog.textContent).not.toContain(member);
    const email = dialog.querySelector('input[type="email"]')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(email, member);
      email.dispatchEvent(new Event("input", { bubbles: true }));
    });
    api.mockResolvedValueOnce(doctors);
    await click(button("Add a person", dialog));
    expect(api).toHaveBeenLastCalledWith(managedGroupMembersPath(teamId), { method: "PUT", body: JSON.stringify({ email: member, member: true }) });
    expect(dialog.textContent).toContain(member);
  });

  it("hides the entry with no assignments and discards a roster when its scope is revoked", async () => {
    api.mockResolvedValue({ rosters: [] });
    await act(() => root.render(createElement(ManagedGroupsButton)));
    expect(button("Managed access groups")).toBeUndefined();
    api.mockResolvedValue({ rosters: [doctors] });
    await act(() => { window.dispatchEvent(new Event("focus")); });
    await click(button("Managed access groups"));
    api.mockRejectedValueOnce(new ApiError("No such managed group.", 404));
    await click(button(`Remove ${member}`));
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("No such managed group.");
    expect(dialog.textContent).not.toContain(member);
    api.mockResolvedValue({ rosters: [] });
    await click(button("Close", dialog));
    expect(button("Managed access groups")).toBeUndefined();
    expect(api).toHaveBeenLastCalledWith(MANAGED_GROUPS_PATH, expect.objectContaining({ signal: expect.anything() }));
  });

  it("assigns and revokes managers from the administrator's list of eligible members", async () => {
    const path = groupManagersPath(teamId);
    api.mockResolvedValueOnce({ managers: [manager], eligibleMembers: [manager, member] });
    await act(() => root.render(createElement(GroupManagersEditor, { teamId, busy: false })));
    const select = host.querySelector("select")!;
    expect(Array.from(select.options, ({ value }) => value)).toEqual(["", member]);
    await act(() => {
      select.value = member;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    api.mockResolvedValueOnce({ managers: [manager, member], eligibleMembers: [manager, member] });
    await click([...host.querySelectorAll("button")].find((candidate) => candidate.textContent === "Assign group manager"));
    expect(api).toHaveBeenLastCalledWith(path, { method: "PUT", body: JSON.stringify({ email: member, manager: true }) });
    api.mockResolvedValueOnce({ managers: [member], eligibleMembers: [manager, member] });
    await click(button(`Remove ${manager}`, host));
    expect(api).toHaveBeenLastCalledWith(path, { method: "PUT", body: JSON.stringify({ email: manager, manager: false }) });
    expect(button(`Remove ${manager}`, host)).toBeUndefined();
  });

  it("shows neither the entry nor the editor on a clinic server, or to a viewer not yet known, and asks the server nothing", async () => {
    const clinic = { shared: true, approvalDefault: "ask", approvalCeiling: "auto", ownerSet: true } as const;
    const clinicViewers: import("@/lib/viewer").Viewer[] = [
      { kind: "person", person: { id: "u", email: "a@c.example", name: "A", role: "admin", heads: [], departments: [] }, clinic },
      { kind: "person", person: { id: "u", email: "a@c.example", name: "A", role: "staff", heads: ["Nursing"], departments: ["Nursing"] }, clinic },
      { kind: "other", admin: true, clinic },
      { kind: "unknown" },
    ];
    api.mockResolvedValue({ rosters: [doctors], managers: [manager], eligibleMembers: [manager, member] });
    for (const next of clinicViewers) {
      viewer.current = next;
      await act(() => root.render(createElement("div", null, createElement(ManagedGroupsButton), createElement(GroupManagersEditor, { teamId, busy: false }))));
      expect(host.querySelector("[data-managed-groups]"), JSON.stringify(next)).toBeNull();
      expect(host.querySelector("[data-group-managers]"), JSON.stringify(next)).toBeNull();
    }
    expect(api).not.toHaveBeenCalled();
  });
});

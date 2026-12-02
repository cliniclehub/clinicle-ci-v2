// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/state/api";
import { LicensingPage } from "./LicensingPage";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/api", async importOriginal => ({ ...await importOriginal<typeof import("@/state/api")>(), api }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const claims = { licenseId: "license-1", organization: "Fixture Clinic", validFrom: "2026-11-30T00:00:00.000Z",
  expiresAt: "2027-01-01T00:00:00.000Z", sequence: 1, features: ["agent.run"] };
const snapshot = { status: "unlicensed", license: null, reason: null, activatedAt: null, remainingDays: null, productId: "clinicle-intelligence",
  installationId: "site-1", graceEndsAt: null, entitlements: [] };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const click = (label: string) => [...host.querySelectorAll("button")].find(button => button.textContent === label)!.click();

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  api.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

it("shows loading and denies access without reading any protected data", async () => {
  let respond: (data: object) => void = () => {};
  api.mockImplementation(() => new Promise<object>(resolve => { respond = resolve; }));
  act(() => root.render(<LicensingPage />));
  expect(host.textContent).toContain("Loading subscription");
  await act(async () => respond({ read: false }));
  expect(host.textContent).toContain("does not have permission");
  expect(api).toHaveBeenCalledTimes(1);
});

it("validates a dropped license, previews successful verification, and imports only after confirmation", async () => {
  let imported = false;
  api.mockImplementation(async (path, method) => {
    if (path.endsWith("/access")) return { read: true, import: true, exportRequest: true, audit: true };
    if (path.endsWith("/history") || path.endsWith("/audit")) return { rows: [], next: null };
    if (path.endsWith("/preview")) {
      if (JSON.parse(method.body).artifact === "bad") throw new ApiError("The license signature is invalid.", 422);
      return { license: claims };
    }
    if (path.endsWith("/import")) { imported = true; return { license: claims }; }
    return imported ? { ...snapshot, status: "active", license: claims } : snapshot;
  });
  await act(async () => root.render(<LicensingPage />));
  expect(host.textContent).toContain("Unlicensed");

  async function drop(contents: string, name = "fixture.license") {
    const target = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Drop a .license file"))!;
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [new File([contents], name)] } });
    await act(async () => { target.dispatchEvent(event); });
  }

  await drop("anything", "fixture.txt");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("non-empty .license");
  await drop("bad");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("signature is invalid");
  await drop("signed");
  expect(host.textContent).toContain("Verified license preview");
  expect(host.textContent).toContain("Fixture Clinic");
  expect(imported).toBe(false);
  await act(async () => click("Confirm installation"));
  expect(imported).toBe(true);
  expect(host.textContent).toContain("License installed successfully");
  expect(host.textContent).toContain("Active");
});

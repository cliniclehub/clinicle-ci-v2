import { describe, expect, it } from "vitest";
import { privateDesktopViewerUrl } from "./DesktopKinds";

const status = (patch: Record<string, unknown> = {}) => ({
  runtime: "docker", daemonUp: true, image: true, ready: true, container: "running", viewer_url: "/desktop-viewer#target=local%2Fshared", ...patch,
}) as Parameters<typeof privateDesktopViewerUrl>[0];

describe("privateDesktopViewerUrl", () => {
  it("opens the viewer link the server gave, for a ready running desktop", () => {
    expect(privateDesktopViewerUrl(status())).toBe("/desktop-viewer#target=local%2Fshared");
  });

  it("offers nothing until the desktop is ready and running with a viewer", () => {
    expect(privateDesktopViewerUrl(null)).toBeNull();
    expect(privateDesktopViewerUrl(status({ ready: false }))).toBeNull();
    expect(privateDesktopViewerUrl(status({ container: "stopped" }))).toBeNull();
    expect(privateDesktopViewerUrl(status({ viewer_url: "" }))).toBeNull();
    expect(privateDesktopViewerUrl(status({ viewer_url: undefined }))).toBeNull();
  });
});

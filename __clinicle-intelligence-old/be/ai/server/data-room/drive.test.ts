import { describe, expect, it, vi } from "vitest";

import { createDriveClient } from "./drive.ts";
import { DataRoomError } from "./errors.ts";
import type { ServiceAccountTokens } from "./google-auth.ts";

const tokens: ServiceAccountTokens = { token: async () => "tok", invalidate() {}, email: () => null };
const folder = "application/vnd.google-apps.folder";
const reply = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init });
const file = (id: string, parents: string[], mimeType = "text/plain") => ({ id, name: `${id}.txt`, mimeType, modifiedTime: "2026-01-01T00:00:00Z", parents, size: "12", webViewLink: `https://drive.google.com/file/d/${id}/view` });

function client(handler: (url: URL) => Response) {
  const fake = vi.fn<typeof fetch>(async (input) => handler(new URL(String(input))));
  const sleep = vi.fn(async () => {});
  return { drive: createDriveClient({ tokens, fetch: fake, sleep, random: () => 0 }), fake, sleep };
}

describe("Drive client", () => {
  it("lists a folder tree across pages and subfolders", async () => {
    const { drive, fake } = client((url) => {
      if (url.pathname.endsWith("/files/root")) return reply({ id: "root", mimeType: folder });
      const q = url.searchParams.get("q")!;
      if (q.startsWith("'root'")) {
        return url.searchParams.get("pageToken") ? reply({ files: [file("b", ["root"])] })
          : reply({ files: [file("a", ["root"]), file("sub", ["root"], folder)], nextPageToken: "p2" });
      }
      return reply({ files: [file("c", ["sub"])] });
    });
    const tree = await drive.listTree("root");
    expect(tree.folders).toEqual(["root", "sub"]);
    expect(tree.files.map(({ id }) => id)).toEqual(["a", "b", "c"]);
    expect(tree.files[0]).toMatchObject({ size: 12, link: "https://drive.google.com/file/d/a/view" });
    const listing = new URL(String(fake.mock.calls[1]![0]));
    expect(listing.searchParams.get("supportsAllDrives")).toBe("true");
    expect(listing.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    expect(listing.searchParams.get("pageSize")).toBe("1000");
  });

  it("retries a 429 after Retry-After and then succeeds", async () => {
    let calls = 0;
    const { drive, sleep } = client(() => ++calls === 1 ? new Response("", { status: 429, headers: { "retry-after": "3" } }) : reply({ startPageToken: "9" }));
    expect(await drive.startPageToken()).toBe("9");
    expect(calls).toBe(2);
    expect(sleep).toHaveBeenCalledWith(3000, undefined);
  });

  it("does not retry a 404 and names the missing folder", async () => {
    const { drive, fake } = client(() => new Response("", { status: 404 }));
    const error = await drive.listTree("gone").catch((e: DataRoomError) => e);
    expect(error).toMatchObject({ code: "folder_not_found" });
    expect(fake).toHaveBeenCalledTimes(1);
  });

  it("gives up with drive_unavailable after five attempts", async () => {
    const { drive, fake } = client(() => new Response("", { status: 503 }));
    expect(await drive.startPageToken().catch((e: DataRoomError) => e.code)).toBe("drive_unavailable");
    expect(fake).toHaveBeenCalledTimes(5);
  });

  it("reports a body cut off mid-download as Drive being unavailable, not as a damaged file", async () => {
    const { drive } = client(() => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } })));
    await expect(drive.download("a")).rejects.toMatchObject({ code: "drive_unavailable" });
  });

  it("keeps only Drive's own https links and drops direction controls from names, since both are shown in the app", async () => {
    const { drive } = client((url) => url.pathname.endsWith("/files/root") ? reply({ id: "root", mimeType: folder })
      : reply({ files: [{ ...file("a", ["root"]), webViewLink: "javascript:alert(1)", name: "x\u2069\u202Efdp.exe" }, { ...file("b", ["root"]), webViewLink: "https://docs.google.com/document/d/b/edit" }] }));
    const { files } = await drive.listTree("root");
    expect(files[0]!.name).toBe("xfdp.exe");
    expect(files.map(({ link }) => link)).toEqual(["https://drive.google.com/file/d/a/view", "https://docs.google.com/document/d/b/edit"]);
  });
});

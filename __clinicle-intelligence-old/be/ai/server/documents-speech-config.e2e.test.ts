import { describe, expect, it } from "vitest";
import { launchVerificationServer } from "../../../devops/scripts/agent-app/control-omb.ts";

describe("the stt and documents settings on a real server", () => {
  it("shows an admin the settings and readiness, a client only the flags, and refuses a client's save and a bad value", async () => {
    const fixture = await launchVerificationServer();
    const remote = { "x-forwarded-for": "198.51.100.18", "x-forwarded-proto": "https" };
    const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${fixture.info.url}${path}`, {
        method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const pair = async (scopes: string[]) => {
      const opened = await api("POST", "/api/auth/pairing", { scopes });
      const paired = await api("POST", "/api/auth/pair", { code: opened.body.code, label: "Settings fixture" }, remote);
      return { ...remote, authorization: `Bearer ${paired.body.token}` };
    };
    try {
      const client = await pair(["client"]);
      const owner = (await api("GET", "/api/config")).body;
      expect(owner.stt).toMatchObject({ ready: false, reason: "not-configured", provider: "local", serviceUrl: "", timeoutMs: 60_000 });
      expect(owner.documents).toMatchObject({ ready: false, sandboxReady: false, socket: "", maxSlides: 20, retentionDays: 7 });

      const documents = { socket: "/run/fixture/documents.sock", sandboxSocket: "/run/fixture/sandbox.sock" };
      expect((await api("PATCH", "/api/config", { stt: { serviceUrl: "http://127.0.0.1:18000", engineUrl: "http://127.0.0.1:18001", languages: ["ar"], timeoutMs: 30_000 }, documents })).status).toBe(200);
      const changed = (await api("GET", "/api/config")).body;
      expect(changed.stt).toMatchObject({ serviceUrl: "http://127.0.0.1:18000", languages: ["ar"], timeoutMs: 30_000 });
      expect(changed.documents).toMatchObject({ ...documents, ready: true, sandboxReady: true });
      expect((await api("PATCH", "/api/config", { documents: { enabled: false } })).status).toBe(200);
      expect((await api("GET", "/api/config")).body.documents).toMatchObject({ ready: false, sandboxReady: false });
      expect((await api("PATCH", "/api/config", { stt: { provider: "off" } })).status).toBe(200);
      expect((await api("GET", "/api/config")).body.stt).toMatchObject({ ready: false, reason: "off" });

      const seen = (await api("GET", "/api/config", undefined, client)).body;
      expect(seen.stt).toEqual({ ready: false, provider: "off", languages: ["ar"], defaultLanguage: "auto", maxClipSeconds: 300, capWarningSeconds: 15, livePauseMs: 900, timeoutMs: 30_000, lidMinSeconds: 2 });
      expect(seen.documents).toEqual({ ready: false });
      expect(JSON.stringify(seen)).not.toContain("fixture/documents.sock");
      expect((await api("PATCH", "/api/config", { stt: { provider: "local" } }, client)).status).toBe(403);
      expect((await api("PATCH", "/api/config", { stt: { timeoutMs: 999_999 } })).status).toBe(400);
      expect((await api("PATCH", "/api/config", { documents: { sandboxCpus: 2 } })).status).toBe(400);
      expect((await api("PATCH", "/api/config", { stt: { languages: ["ar", "en", "fr"] } })).status).toBe(200);
      expect((await api("PATCH", "/api/config", { stt: { defaultLanguage: "fr" } })).status).toBe(200);
      expect((await api("PATCH", "/api/config", { stt: { languages: ["ar"] } })).status).toBe(400);
      expect((await api("GET", "/api/config")).body.stt).toMatchObject({ languages: ["ar", "en", "fr"], defaultLanguage: "fr" });
    } finally {
      await fixture.close();
    }
  }, 60_000);
});

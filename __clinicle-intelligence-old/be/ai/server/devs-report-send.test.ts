import { describe, expect, it, vi } from "vitest";

import type { DevsReportPayload } from "./devs-report.ts";
import { askReportStatus, bugReportEndpoint, bugReportsHomeSignature, bugReportStatusEndpoint, devsDelivery, devsReportsOn, devsStatusAsker, sendDevsReport } from "./devs-report-send.ts";

const PAYLOAD: DevsReportPayload = {
  installId: "4b7c1f2e-0a9d-4c2b-9f1e-6d5a4b3c2d1e", source: "bot", description: "it broke", appVersion: "0.1.128", platform: "darwin arm64, desktop app",
  diagnostics: "Clinicle Intelligence @devs report", contactEmail: "ada@example.com", contact: "ada@example.com",
};

const HOME = { machineId: "machine-1", bootstrapSecret: "b".repeat(43) };

function endpoint(...answers: Array<Response | Error>) {
  const sent: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    sent.push({ url, init, body: JSON.parse(String(init.body)) });
    const next = answers.shift();
    if (!next || next instanceof Error) throw next ?? new Error("no answer");
    return next;
  }) as unknown as typeof fetch;
  return { sent, fetcher };
}
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("sending a @devs report", () => {
  it("posts the payload as JSON and reads the report id", async () => {
    const { sent, fetcher } = endpoint(answer(201, { id: "6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c" }));
    expect(await sendDevsReport("https://cloud.example/api/bug-reports", PAYLOAD, fetcher)).toEqual({ ok: true, id: "6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.init).toMatchObject({ method: "POST", redirect: "error" });
    expect(sent[0]!.body).toEqual(PAYLOAD);
  });

  it("sends again without the address when the endpoint refuses only that", async () => {
    const { sent, fetcher } = endpoint(answer(400, { error: "contactEmail must be an email address of at most 254 characters, or left out." }), answer(201, { id: "r2" }));
    expect(await sendDevsReport("https://cloud.example/api/bug-reports", PAYLOAD, fetcher)).toEqual({ ok: true, id: "r2" });
    expect(sent.map(({ body }) => "contactEmail" in body || "contact" in body)).toEqual([true, false]);
  });

  it("tells a report worth sending later from one the endpoint refused", async () => {
    const send = async (...answers: Array<Response | Error>) => sendDevsReport("https://cloud.example/api/bug-reports", PAYLOAD, endpoint(...answers).fetcher);
    expect(await send(answer(429, { error: "Too many bug reports from this app.", retryAfter: 1_200 }))).toEqual({ ok: false, retry: true, why: "limited", retryAfterMs: 1_200_000 });
    expect(await send(answer(429, {}, { "retry-after": "90" }))).toEqual({ ok: false, retry: true, why: "limited", retryAfterMs: 90_000 });
    expect(await send(new TypeError("fetch failed"))).toEqual({ ok: false, retry: true, why: "offline" });
    expect(await send(answer(503, { error: "down" }))).toEqual({ ok: false, retry: true, why: "server" });
    expect(await send(answer(404, { error: "Not found." }))).toEqual({ ok: false, retry: true, why: "server" });
    expect(await send(answer(201, { id: "not an id!" }))).toEqual({ ok: false, retry: true, why: "server" });
    expect(await send(answer(400, { error: "description must be 1 to 10,000 characters of text." })))
      .toEqual({ ok: false, retry: false, why: "refused", detail: "description must be 1 to 10,000 characters of text." });
    expect(await send(answer(413, { error: "The bug report is larger than 600 KB." }))).toMatchObject({ ok: false, retry: false, why: "refused" });
  });

  it("never posts a body over the endpoint's 600 KB", async () => {
    const { sent, fetcher } = endpoint(answer(201, { id: "r3" }));
    const outcome = await sendDevsReport("https://cloud.example/api/bug-reports", { ...PAYLOAD, diagnostics: "x".repeat(700 * 1024) }, fetcher);
    expect(outcome).toMatchObject({ ok: false, retry: false, why: "refused" });
    expect(sent).toHaveLength(0);
  });
});

describe("where reports go", () => {
  it("is the https or loopback address in OMB_BUG_REPORT_URL", () => {
    for (const url of ["http://127.0.0.1:4400/api/bug-reports", "http://localhost:4400/api/bug-reports", "https://reports.example/api/bug-reports"]) {
      expect(bugReportEndpoint({ OMB_BUG_REPORT_URL: ` ${url} ` })).toBe(url);
    }
  });

  it("is nowhere without one: no built-in address, no staging, nothing for an address it will not use", () => {
    for (const env of [{}, { OMB_BUG_REPORT_URL: "  " }, { OMB_CLOUD_STAGING: "1" }, { OMB_CLOUD_ADMIN_URL: "https://cloud.openmausbot.com" },
      { OMB_BUG_REPORT_URL: "http://192.0.2.1/api/bug-reports" }, { OMB_BUG_REPORT_URL: "https://user:pw@evil.example/x" }, { OMB_BUG_REPORT_URL: "not an address" }]) {
      expect(bugReportEndpoint(env), JSON.stringify(env)).toBeNull();
      expect(devsReportsOn(env)).toBe(false);
    }
  });

  it("gives the server no way to send or ask while reports are off, and says why for an address it will not use", () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const off = endpoint(answer(201, { id: "r" }));
      expect(devsDelivery({}, HOME, off.fetcher)).toEqual({});
      expect(warned).not.toHaveBeenCalled();
      expect(devsDelivery({ OMB_BUG_REPORT_URL: "http://192.0.2.1/x" }, HOME, off.fetcher)).toEqual({});
      expect(warned).toHaveBeenCalledOnce();
      expect(off.sent).toHaveLength(0);
    } finally { warned.mockRestore(); }
  });

  it("sends and asks only at the address given", async () => {
    const on = endpoint(answer(200, { id: "r", reports: [], notify: true }));
    const delivery = devsDelivery({ OMB_BUG_REPORT_URL: "https://reports.example/api/bug-reports" }, HOME, on.fetcher);
    await delivery.send!({ installId: "i", source: "bot", description: "d", appVersion: "1", platform: "p", diagnostics: "" });
    await delivery.askStatus!({ installId: "i", ids: ["r"] });
    expect(on.sent.map((request) => request.url)).toEqual(["https://reports.example/api/bug-reports", "https://reports.example/api/bug-reports/status"]);
    // A Cloud home's status question stays signed.
    expect(on.sent[1]!.init!.headers).toMatchObject({ "x-omb-cloud-machine": "machine-1" });
  });
});

describe("asking what became of the reports this app sent", () => {
  const QUESTION = { installId: "4b7c1f2e-0a9d-4c2b-9f1e-6d5a4b3c2d1e", ids: ["6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c"] };
  const ANSWER = { reports: [{ id: QUESTION.ids[0], status: "fixed", fixedIn: "0.1.135" }], notify: true };

  it("asks the report endpoint's origin, unsigned from the desktop and signed by a Cloud home with the secret it shares with the Admin", async () => {
    expect(bugReportStatusEndpoint("https://cloud.openmausbot.com/api/bug-reports")).toBe("https://cloud.openmausbot.com/api/bug-reports/status");
    expect(bugReportStatusEndpoint("http://127.0.0.1:4400/api/bug-reports")).toBe("http://127.0.0.1:4400/api/bug-reports/status");
    const desktop = endpoint(answer(200, ANSWER));
    expect(await devsStatusAsker("https://cloud.example/api/bug-reports", null, desktop.fetcher)(QUESTION)).toEqual(ANSWER);
    expect(desktop.sent[0]!.url).toBe("https://cloud.example/api/bug-reports/status");
    expect(desktop.sent[0]!.init).toMatchObject({ method: "POST", redirect: "error" });
    expect(desktop.sent[0]!.body).toEqual(QUESTION);
    expect(Object.keys(desktop.sent[0]!.init.headers as Record<string, string>).filter((name) => name.startsWith("x-omb-cloud"))).toEqual([]);

    const home = { machineId: "cm-test-home", bootstrapSecret: "s".repeat(43) }, cloud = endpoint(answer(200, ANSWER));
    expect(await askReportStatus("https://cloud.example/api/bug-reports/status", QUESTION, home, cloud.fetcher, () => 1_792_670_400_000)).toEqual(ANSWER);
    const headers = cloud.sent[0]!.init.headers as Record<string, string>, raw = String(cloud.sent[0]!.init.body);
    expect(headers).toMatchObject({ "x-omb-cloud-machine": "cm-test-home", "x-omb-cloud-timestamp": "1792670400" });
    expect(headers["x-omb-cloud-signature"]).toBe(`v1=${bugReportsHomeSignature(home.bootstrapSecret, home.machineId, "1792670400", headers["x-omb-cloud-nonce"]!, raw)}`);
    expect(JSON.stringify(cloud.sent)).not.toContain(home.bootstrapSecret);
  });

  it("signs exactly as the Admin checks it", () => {
    // The same vector is pinned in openmaus-cloud tests/bug-report-fixes.test.ts.
    expect(bugReportsHomeSignature("s".repeat(43), "cm-test-home", "1792670400", "nonce-nonce-nonce-1", '{"installId":"install_0001","ids":[]}')).toBe("yk4dl82CpryMBfCaT18e_sJ6uihfo3dPHVP4prToXL8");
  });

  it("has no answer from an Admin before this route, a refusal, an answer it can't read, or no network: asked again later", async () => {
    const ask = async (reply: Response | Error) => askReportStatus("https://cloud.example/api/bug-reports/status", QUESTION, null, endpoint(reply).fetcher);
    expect(await ask(answer(404, { error: "Not found." }))).toBeNull();
    expect(await ask(answer(429, { error: "Too many questions.", retryAfter: 60 }))).toBeNull();
    expect(await ask(answer(200, { reports: [{ id: "x", status: "done", fixedIn: null }], notify: true }))).toBeNull();
    expect(await ask(answer(200, { reports: [{ id: "x", status: "fixed", fixedIn: "soon" }], notify: true }))).toBeNull();
    expect(await ask(answer(200, { reports: [] }))).toBeNull();
    expect(await ask(new TypeError("fetch failed"))).toBeNull();
    // Only what it was asked: at most 50 reports at once.
    const many = endpoint(answer(200, { reports: [], notify: true }));
    await askReportStatus("https://cloud.example/api/bug-reports/status", { ...QUESTION, ids: Array.from({ length: 60 }, (_, index) => `r${index}`) }, null, many.fetcher);
    expect((many.sent[0]!.body.ids as string[]).length).toBe(50);
  });
});

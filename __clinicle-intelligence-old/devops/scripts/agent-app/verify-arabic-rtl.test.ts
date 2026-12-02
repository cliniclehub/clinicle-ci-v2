import { describe, expect, it } from "vitest";

import { fixtureServerUrl, portRangeRefusal } from "./verify-arabic-rtl.ts";

describe("the Arabic RTL fixture's guards", () => {
  it("never lets a port range reach the live app's 8799 or 8800", () => {
    expect(portRangeRefusal(undefined)).toBeNull();
    expect(portRangeRefusal("19900-19999")).toBeNull();
    expect(portRangeRefusal(" 19900-19999 ")).toBeNull();
    expect(portRangeRefusal("8700-8798")).toBeNull();
    expect(portRangeRefusal("8790-8799")).toMatch(/8799/);
    expect(portRangeRefusal("8800-8900")).toMatch(/8800/);
    expect(portRangeRefusal("8000-9000")).toMatch(/8799/);
  });

  it("mounts only on a loopback fixture server, never the live app", () => {
    expect(fixtureServerUrl("http://127.0.0.1:19942")).toBe("http://127.0.0.1:19942");
    expect(fixtureServerUrl("http://127.0.0.1:19942/")).toBe("http://127.0.0.1:19942");
    expect(() => fixtureServerUrl("http://127.0.0.1:8799")).toThrow(/8799/);
    expect(() => fixtureServerUrl("http://127.0.0.1:8800")).toThrow(/8800/);
    expect(() => fixtureServerUrl("http://localhost:19942")).toThrow(/127\.0\.0\.1/);
    expect(() => fixtureServerUrl("https://127.0.0.1:19942")).toThrow(/127\.0\.0\.1/);
    expect(() => fixtureServerUrl("http://127.0.0.1:19942/__arabic-rtl.html")).toThrow(/printed url/);
    expect(() => fixtureServerUrl("http://127.0.0.1")).toThrow(/printed url/);
    expect(() => fixtureServerUrl("not a url")).toThrow(/printed url/);
  });
});

// T2 (SPEC §D-4): every route sample matches its own rule, every rule the expander leaves has hand samples, and the scan
// reads index.ts and every routes/ module with a path guard.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { AUTH_MATRIX_ENDPOINTS, expandRule, HAND_SAMPLES, pathsOf, routeSamples, SCAN_MISSES, scanGuards, UnexpandedRule } from "./route-samples.ts";
import { CLIENT_ALLOW, PLATFORM_ALLOW, SERVICE_ALLOW } from "./scope.ts";

const SERVER = new URL("../../", import.meta.url);
const guards = scanGuards();
const rules = [...[...CLIENT_ALLOW, ...SERVICE_ALLOW, ...PLATFORM_ALLOW].map((rule) => rule.path), ...guards.flatMap((guard) => (typeof guard.path === "string" ? [] : [guard.path]))];

describe("the expander", () => {
  it("writes the spec's paths", () => {
    expect(expandRule(/^\/api\/bots\/[\w-]+\/tasks$/)).toEqual(["/api/bots/x0/tasks"]);
    expect(expandRule(/^\/api\/attachments\/[\w.-]+$/)).toEqual(["/api/attachments/x0.y"]);
    expect(expandRule(/^\/api\/people\/u_[\w-]{16}$/)).toEqual([`/api/people/u_${"a".repeat(16)}`]);
    expect(expandRule(/^\/api\/people\/(?:owner|u_[\w-]{16}\/password-reset)$/)).toEqual(["/api/people/owner", `/api/people/u_${"a".repeat(16)}/password-reset`]);
    expect(expandRule(/^\/api\/features\/notes(?:\/[\w-]{1,64})?$/)).toEqual(["/api/features/notes", "/api/features/notes/a"]);
    expect(expandRule(/^\/api\/internal\//)).toEqual(["/api/internal/"]);
  });

  it("refuses what it does not handle", () => {
    for (const rule of [/^\/api\/(?!x)[\w-]+$/, /^\/api\/(a)\1$/, /^\/api\/x(?:\/|$)/, /^\/api\/\bx$/]) expect(() => expandRule(rule), rule.source).toThrow(UnexpandedRule);
  });
});

describe("the samples", () => {
  it("each matches its own rule, from the expander or by hand", () => {
    const wrong: string[] = [];
    for (const rule of rules) for (const path of pathsOf(rule)) if (!rule.test(path)) wrong.push(`${path} for /${rule.source}/`);
    expect(wrong).toEqual([]);
  });

  it("are written by hand only for rules the expander leaves, and every such rule has them", () => {
    const left = new Set(rules.filter((rule) => {
      try {
        expandRule(rule);
        return false;
      } catch (error) {
        if (!(error instanceof UnexpandedRule)) throw error;
        return true;
      }
    }).map((rule) => rule.source));
    expect(Object.keys(HAND_SAMPLES).sort()).toEqual([...left].sort());
  });

  it("are each method and path once, the auth matrix's endpoints among them", () => {
    const samples = routeSamples();
    const keys = samples.map((sample) => `${sample.method} ${sample.path}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(samples.filter((sample) => !/^[A-Z]+$/.test(sample.method) || !sample.path.startsWith("/api/"))).toEqual([]);
    for (const { method, path } of AUTH_MATRIX_ENDPOINTS) expect(keys).toContain(`${method} ${path}`);
  });

  it("add by hand only requests the allow-lists, the auth matrix and the scan do not make", () => {
    const samples = routeSamples();
    const made = SCAN_MISSES.map(({ method, path }) => samples.find((sample) => sample.method === method && sample.path === path)?.source);
    expect(made).toEqual(SCAN_MISSES.map(() => "missed by the scan"));
  });

  it("ask HEAD and OPTIONS of every path, which no rule lists", () => {
    const samples = routeSamples();
    const keys = new Set(samples.map((sample) => `${sample.method} ${sample.path}`));
    const paths = [...new Set(samples.map((sample) => sample.path))];
    expect(paths.filter((path) => !keys.has(`HEAD ${path}`) || !keys.has(`OPTIONS ${path}`))).toEqual([]);
  });

  it("the auth matrix's endpoints are the ones its suite asks", () => {
    const suite = readFileSync(new URL("auth-matrix.e2e.test.ts", SERVER), "utf8");
    const block = suite.slice(suite.indexOf("const ENDPOINTS"), suite.indexOf("];", suite.indexOf("const ENDPOINTS")));
    const asked = [...block.matchAll(/\["([A-Z]+)", "([^"?]+)/g)].map((match) => ({ method: match[1], path: match[2] }));
    expect(asked).toEqual(AUTH_MATRIX_ENDPOINTS);
  });
});

describe("the scan", () => {
  it("reads index.ts and every routes/ module with a path guard", () => {
    const scanned = new Set(guards.map((guard) => guard.file));
    expect(scanned).toContain("index.ts");
    const guarded = (readdirSync(new URL("routes/", SERVER)) as string[])
      .filter((file) => file.endsWith(".ts") && !file.includes(".test."))
      .filter((file) => /\bpath\s*[!=]==\s*"\/api\/|\bpath\.match\(\/\^\\\/api|\/\^\\\/api[^\n]*\/\.exec\(path\)/.test(readFileSync(new URL(`routes/${file}`, SERVER), "utf8")))
      .map((file) => `routes/${file}`);
    expect(guarded.length).toBeGreaterThan(10);
    expect(guarded.filter((file) => !scanned.has(file))).toEqual([]);
  });

  it("takes the method named on the guard's line, else every method", () => {
    const named = guards.find((guard) => guard.file === "routes/helper-suggestion.ts" && guard.path === "/api/helpers/suggestion/not-now");
    expect(named?.methods).toEqual(["POST"]);
    const unnamed = guards.find((guard) => guard.file === "routes/data-room.ts" && guard.path === "/api/data-room/status");
    expect(unnamed?.methods).toEqual(["GET", "POST", "PUT", "PATCH", "DELETE"]);
  });
});

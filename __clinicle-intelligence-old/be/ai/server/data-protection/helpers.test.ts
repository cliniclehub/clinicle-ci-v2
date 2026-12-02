import { expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { createDecider } from "../decider/index.ts";
import workersFixture from "../extractor/fixtures/workers-ai-clairic.json" with { type: "json" };
import { createExtractor } from "../extractor/index.ts";
import type { ExtractInput, FieldSchema } from "../extractor/types.ts";
import type { OutboundRecord } from "./audit.ts";
import { createDataProtection } from "./guard.ts";
import { DEFAULT_POLICY, type DataProtectionPolicy } from "./policy.ts";

const ROOM: AppConfig = { decider: { enabled: true, key: "jev_unit_key_0123456789", jobs: { roomRouting: true } } };
const EXTRACT: AppConfig = { decider: { enabled: true, workersAiToken: "cf_unit_token_0123456789", workersAiAccountId: "fedcba9876543210fedcba9876543210" } };
const STATE = { new_message: { from: "Nurse", text: "Patient: Layla Haddad needs a bed" } };
const QUESTION = { instructions: "Which bot should answer `new_message`?", options: { theo: "Theo", maya: "Maya" } };

function helpers(policy: DataProtectionPolicy) {
  const records: OutboundRecord[] = [];
  const protection = createDataProtection({ policy: () => policy, audit: (record) => records.push(record) });
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}", { status: 500 }));
  const decider = createDecider({ config: () => ROOM, fetch: fetchImpl as unknown as typeof fetch, outboundAllowed: () => protection.authorizeHelper("decider") });
  const extractor = createExtractor({ config: () => EXTRACT, fetch: fetchImpl as unknown as typeof fetch, timeZone: () => "UTC", outboundAllowed: () => protection.authorizeHelper("extractor") });
  return { records, fetchImpl, decider, extractor };
}

it("sends no room message or file to a hosted helper service while conversations are restricted, and audits the refusal", async () => {
  const { records, fetchImpl, decider, extractor } = helpers({ ...DEFAULT_POLICY, conversations: "local-only" });
  expect(await decider.choose("roomRouting", STATE, QUESTION)).toEqual({ ok: false, reason: "disabled" });
  expect(await extractor.extract("botExtract", workersFixture.fields as FieldSchema, workersFixture.input as ExtractInput)).toEqual({ ok: false, reason: "disabled" });
  expect(await extractor.extract("inboxTriage", workersFixture.fields as FieldSchema, workersFixture.input as ExtractInput)).toEqual({ ok: false, reason: "disabled" });
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(records.map(({ instanceId, decision, reason }) => [instanceId, decision, reason])).toEqual([
    ["helper:decider", "refused", "local-only"], ["helper:extractor", "refused", "local-only"], ["helper:extractor", "refused", "local-only"],
  ]);
  expect(JSON.stringify(records)).not.toContain("Layla");
});

it("still reaches the helper services when conversations are unrestricted, recording each decision", async () => {
  const { records, fetchImpl, decider } = helpers(DEFAULT_POLICY);
  await decider.choose("roomRouting", STATE, QUESTION);
  expect(fetchImpl).toHaveBeenCalled();
  expect(records).toMatchObject([{ instanceId: "helper:decider", decision: "sent" }]);
});

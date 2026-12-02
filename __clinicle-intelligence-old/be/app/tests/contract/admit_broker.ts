// The connected-apps service's own code with a fake Composio behind it (be/ai/server/testing/broker-fake.ts), on
// loopback, for test_admit_shadow_contract.py: prints `@admit {url, token, accounts}` once ready, then takes one JSON command a
// line on stdin ({"deliver": [triggerId, data, id]} or {"close": true}) and answers each with `@admit` and a JSON line. The service logs other lines.
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";

// The Worker's sources import their siblings without an extension, as its bundler resolves them; Node 24 does not.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".") || /\.[cm]?[jt]s$/.test(specifier)) throw error;
      return nextResolve(`${specifier}.ts`, context);
    }
  },
});

const { startBrokerFake } = await import("../../../ai/server/testing/broker-fake.ts");
const broker = await startBrokerFake();
const owner = await broker.install();
const accounts = { slack: broker.account(owner.userId, "slack", "team"), gmail: broker.account(owner.userId, "gmail", "sales") };
process.stdout.write(`@admit ${JSON.stringify({ url: broker.url, token: owner.token, accounts })}\n`);

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line) as { deliver?: [string, Record<string, unknown>, string]; close?: true };
  if (command.close) break;
  if (command.deliver) {
    const [triggerId, data, id] = command.deliver;
    const response = await broker.deliver(triggerId, data, id);
    process.stdout.write(`@admit ${JSON.stringify({ status: response.status })}\n`);
  }
}
await broker.close();

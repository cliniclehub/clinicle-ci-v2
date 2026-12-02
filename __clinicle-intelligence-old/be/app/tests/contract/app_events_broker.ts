// The connected-apps service for tests/contract/test_app_events_owner_contract.py: the repository's broker fake (the
// service's own code over a fake Composio) on loopback, told what to do on stdin, one JSON object a line.
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";

import { startBrokerFake } from "../../../ai/server/testing/broker-fake.ts";

// The service is Worker code, which names its imports without their extension.
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});

const broker = await startBrokerFake();
const owner = await broker.install();
const gmail = broker.account(owner.userId, "gmail", "sales");
const slack = broker.account(owner.userId, "slack");
// Marked, apart from the service's own log lines.
const say = (message: object) => process.stdout.write(`answer ${JSON.stringify(message)}\n`);
say({ url: broker.url, token: owner.token, gmail, slack });
for await (const line of createInterface({ input: process.stdin })) {
  const asked = JSON.parse(line) as { op: string; triggerId?: string; data?: Record<string, unknown>; id?: string; account?: string; queued?: number };
  if (asked.op === "deliver") say({ status: (await broker.deliver(asked.triggerId!, asked.data!, asked.id)).status });
  else if (asked.op === "expire") say({ status: (await broker.expire(asked.account!)).status });
  else if (asked.op === "queued") { broker.setQueuedToday(owner.id, asked.queued!); say({}); }
  else {
    say({
      waiting: broker.harness.d1.rows("SELECT * FROM events WHERE acked_at IS NULL").length,
      instances: [...broker.harness.composio.instances.values()].map((one) => ({ id: one.id, name: one.trigger_name, config: one.trigger_config, disabled: one.disabled_at !== null })),
    });
  }
}
await broker.close();

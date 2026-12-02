// While the Python app writes the platform store, this server calls an action's webhook (host `deliver`): a saved value
// in what would be sent refuses it as `execute` does, finally, with the answer the app already reads (DECISIONS 109).
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { HeldSecrets } from "../vault-store.ts";
import { platformWorld, sessionOf, type PlatformWorld } from "./agent-platform-world.testkit.ts";
import { DELIVERY_ATTEMPTS_MAX } from "./platform-ledger.ts";

/** What the testkit's executing action says. */
const IN_THE_TITLE = "Open a ticket";
const ALICE = sessionOf("alice@clinic.test");
const TICK = { kind: "tick", tick: "work" } as const;
const REFUSED = { error: "Not sent: the action's title contains a saved password or other secret." };

let world: PlatformWorld | null = null;
const removals: Array<() => void> = [];
afterEach(async () => {
  while (removals.length) removals.pop()!();
  await world?.close();
  world = null;
});

describe("an action's webhook asked of this server for the app", () => {
  it.each(["request", "tick"])("is not called while a saved value is in it, nor tried again, asked by a %s", async (kind) => {
    world = await platformWorld();
    const { app, here, hooks } = world;
    let saved = [IN_THE_TITLE];
    let version = 1;
    const held = new HeldSecrets({ get version() { return version; }, secretValues: () => saved });
    removals.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
    const action = world.executingAction(here.people.alice, here.people.alice);
    const asker = kind === "tick" ? TICK : { kind: "request", auth: ALICE } as const;
    expect(await app.platform.actions.deliverExecuting(action, app.ledger!.approval(action)!)).toEqual({ ...REFUSED, heldField: "title" });
    // The app's contract takes an error and nothing beside it (host_questions.py `deliver`).
    expect(await app.hostSources.deliver(asker, action)).toStrictEqual(REFUSED);
    expect(app.ledger!.delivery(action)).toEqual({ attempts: DELIVERY_ATTEMPTS_MAX });
    saved = [];
    version += 1;
    expect(await app.hostSources.deliver(TICK, action)).toEqual({ error: "This action's webhook was tried as many times as it is." });
    expect(hooks).toHaveLength(0);
  });

  it("is called, and its tries counted as before, while the held values are not in it", async () => {
    world = await platformWorld();
    const { app, here, hooks } = world;
    removals.push(addHeldSecretScrubber((text) => text, () => ({ generation: 1, holds: false })));
    const action = world.executingAction(here.people.alice, here.people.alice);
    expect(await app.hostSources.deliver(TICK, action)).toEqual({ status: 200 });
    expect(app.ledger!.delivery(action)).toEqual({ attempts: 1, status: 200 });
    expect(hooks).toHaveLength(1);
  });
});

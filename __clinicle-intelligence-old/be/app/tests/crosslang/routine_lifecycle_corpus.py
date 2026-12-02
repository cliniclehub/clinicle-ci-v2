"""The run lifecycles routine_lifecycle_driver.ts plays on RoutineManager: named sequences that reach each transition,
and seeded ones for breadth. A port plays the same steps with the same stubs. Synthetic data only."""

from __future__ import annotations

import random
from typing import Any, Final

Step = dict[str, Any]
MINUTE: Final = 60_000
HOUR: Final = 60 * MINUTE
RESETS_AT: Final = 1_781_517_600_000  # 2026-06-15T10:00:00Z, two hours after every scenario starts


def routine(**extra: object) -> dict[str, object]:
    return {
        "botId": "bot-a",
        "name": "Synthetic round",
        "prompt": "Check the synthetic queue.",
        "schedule": {"type": "daily", "time": "09:00", "weekdays": [0, 1, 2, 3, 4, 5, 6]},
        **extra,
    }


def create(**extra: object) -> Step:
    return {"op": "create", "routine": routine(**extra)}


def event(kind: str, **fields: object) -> Step:
    return {"op": "event", "event": {"type": kind, **fields}}


def done(ok: bool = True, **fields: object) -> Step:
    return event("turn.completed", ok=ok, cost=0.25 if ok else None, **fields)


def said(text: str) -> Step:
    return event("item.completed", itemType="assistant_text", text=text)


def error(message: str, **fields: object) -> Step:
    return event("runtime.error", message=message, **fields)


def opened(request: str = "req-1", kind: str = "permission", **fields: object) -> Step:
    return event(
        "request.opened", requestId=request, requestType=kind, tool="Bash", summary="npm run synthetic", **fields
    )


def resolved(request: str = "req-1", source: str = "user", behavior: str = "allow") -> Step:
    return event("request.resolved", requestId=request, source=source, behavior=behavior)


def values(**settings: object) -> Step:
    return {"op": "set", "values": settings}


def advance(ms: int) -> Step:
    return {"op": "advance", "ms": ms}


TICK: Final[Step] = {"op": "tick"}
RUN: Final[Step] = {"op": "run"}
RESTART: Final[Step] = {"op": "restart"}
STARTED: Final = event("turn.started")
BEGIN: Final = (create(), RUN, TICK, STARTED)


def after_retry(*steps: Step) -> list[Step]:
    """Wait out a retry's delay and start the run again."""
    return [advance(2 * MINUTE), TICK, STARTED, *steps]


SCENARIOS: Final[dict[str, list[Step]]] = {
    "completed": [
        *BEGIN, said("Two items, both filed. token=sk-synthetic0000000000000000"), said("Done."),
        done(denials=["Bash"]), TICK,
    ],
    # A run keeps the first 2000 characters of what was said.
    "long-output": [*BEGIN, said("Synthetic ward line. " * 150), done()],
    "scheduled-completed": [create(), advance(HOUR), TICK, STARTED, said("Done."), done()],
    "busy-at-tick": [create(), values(botState="busy"), RUN, TICK, advance(31 * MINUTE), TICK, values(botState="ready"),
                     TICK, STARTED, done()],
    "busy-at-start": [create(), values(startError={"message": "Synthetic thread busy", "code": "thread_busy"}), RUN,
                      TICK, advance(31_000), TICK, advance(HOUR), TICK, advance(31_000), TICK],
    "missing-bot": [create(), values(botState="missing"), RUN, TICK],
    "start-refused": [create(), values(startError={"message": "Synthetic refusal", "status": 409}), RUN, TICK],
    "start-crashed-twice": [create(), values(startError={"message": "Synthetic engine did not start"}), RUN, TICK,
                            advance(MINUTE), TICK],
    "usage-limit-known-reset": [*BEGIN, error("You've hit your usage limit.", limit="engine", limitResetsAt=RESETS_AT),
                                done(False, stopReason="quota"), advance(2 * HOUR + 2 * MINUTE), TICK, STARTED, done()],
    "usage-limit-unknown-reset": [*BEGIN, error("You've hit your usage limit.", limit="engine"),
                                  done(False, stopReason="quota"), RUN, TICK, STARTED,
                                  error("You've hit your usage limit.", limit="engine"), done(False)],
    "usage-limit-backup": [values(backup=True), *BEGIN, error("You've hit your usage limit.", limit="engine"),
                           done(False, stopReason="quota"), *after_retry(done())],
    "auth": [*BEGIN, error("Not logged in. Please run /login"), done(False, stopReason="auth_required"), RUN, TICK,
             STARTED, done(False, stopReason="auth_required"), RUN, TICK, STARTED, done()],
    "auth-backup": [values(backup=True), *BEGIN, done(False, stopReason="auth_required"), *after_retry(done())],
    "rate-limited": [*BEGIN, error("429 rate limit exceeded"), done(False), *after_retry(done())],
    "crash-retried-once": [*BEGIN, said("Half done."), done(False), *after_retry(done(False))],
    "stalled": [*BEGIN, error("The turn stalled.", stalled=True), done(False)],
    "cancelled-stop": [*BEGIN, done(False, stopReason="cancelled")],
    "refusal": [*BEGIN, done(False, stopReason="refusal")],
    "waiting-approval-allowed": [*BEGIN, opened(), advance(10 * MINUTE), resolved("other"), resolved(), said("Done."),
                                 done()],
    "waiting-approval-timeout": [*BEGIN, opened(), advance(HOUR), resolved(source="timeout", behavior="deny"), done()],
    "waiting-question": [*BEGIN, opened(kind="question"), opened("req-2"), advance(MINUTE), resolved(), done()],
    "waiting-on-handoff": [*BEGIN, values(pending=True), done(), advance(MINUTE), TICK, values(pending=False), STARTED,
                           said("The teammate answered."), done()],
    "handoff-person-turn": [*BEGIN, values(pending=True), done(), values(routineTurn=False), STARTED, done()],
    "handoff-refused": [*BEGIN, values(refused="A synthetic hand-off was refused"), done()],
    "run-limit": [create(timeoutMinutes=15), RUN, TICK, STARTED, advance(16 * MINUTE), TICK],
    "run-limit-while-waiting": [create(timeoutMinutes=15), RUN, TICK, STARTED, opened(), advance(HOUR), TICK,
                                resolved(), advance(16 * MINUTE), TICK],
    "cancel-queued": [create(), values(botState="busy"), RUN, TICK, {"op": "cancel"}],
    "cancel-running": [*BEGIN, {"op": "cancel", "reason": "Synthetic stop"}, done(False, stopReason="interrupted")],
    "fail-thread": [*BEGIN, {"op": "fail", "message": "Synthetic failure", "facts": {"cause": "refused"}}],
    "rejected-result": [*BEGIN, said("Unusable."), done(), {"op": "reject", "why": "Synthetic: no usable answer"}],
    "two-failures-alike": [create(), RUN, TICK, STARTED, done(False, stopReason="refusal"), RUN, TICK, STARTED,
                           done(False, stopReason="refusal")],
    "overlap-skip": [create(), advance(HOUR), TICK, STARTED, advance(24 * HOUR), TICK, done(), TICK],
    "restart-running": [*BEGIN, said("Half."), RESTART, *after_retry(done())],
    "restart-twice": [*BEGIN, RESTART, advance(MINUTE), TICK, STARTED, RESTART, TICK],
    "restart-waiting": [*BEGIN, opened(), advance(MINUTE), RESTART, TICK],
    "restart-handoff": [*BEGIN, values(pending=True), done(), RESTART, TICK, values(pending=False), STARTED, done()],
    "restart-queued": [create(), values(botState="busy"), RUN, TICK, RESTART, values(botState="ready"), TICK],
    "stop-flushes-progress": [*BEGIN, said("Progress."), opened(), {"op": "stop"}],
    "close-mid-turn": [*BEGIN, {"op": "close"}, said("Late."), done(False, stopReason="interrupted"), RESTART],
}  # fmt: skip


def seeded(rng: random.Random) -> list[Step]:
    steps: list[Step] = [create(**({"timeoutMinutes": 30} if rng.random() < 0.3 else {})), RUN, TICK]
    choices: tuple[Step, ...] = (
        STARTED, STARTED, said("Synthetic words."), done(), done(), done(False), done(False, stopReason="cancelled"),
        done(False, stopReason="auth_required"), done(False, stopReason="quota"), error("429 rate limit exceeded"),
        error("You've hit your usage limit.", limit="engine", limitResetsAt=RESETS_AT), error("The server overloaded."),
        opened(), opened(kind="question"), resolved(), resolved(source="timeout", behavior="deny"), resolved("other"),
        RUN, TICK, TICK, TICK, advance(59_000), advance(2 * MINUTE), advance(31 * MINUTE), advance(13 * HOUR),
        values(botState="busy"), values(botState="ready"), values(pending=True), values(pending=False),
        values(routineTurn=False), values(backup=True), values(startError={"message": "x", "code": "thread_busy"}),
        values(startError=None), {"op": "cancel"}, {"op": "fail", "message": "Synthetic failure"}, RESTART,
    )  # fmt: skip
    steps += [rng.choice(choices) for _ in range(rng.randrange(8, 30))]
    return steps


def corpus(seed: int, count: int) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    named = [{"name": name, "steps": list(steps)} for name, steps in SCENARIOS.items()]
    return named + [{"name": f"seeded-{n}", "steps": seeded(rng)} for n in range(count)]

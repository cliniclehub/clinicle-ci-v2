"""The seeded inputs test_semantic_parity.py runs through Node's semantic modules and the Python port: operations on
the run index, the roles and the clarifications (with what the stand-ins for the unported registry, interpreter and
checks answer), views for ambiguity detection and relationship candidates, catalogs for the readiness gate, names, and
values for the three schemas. Synthetic data only."""

# ruff: noqa: RUF001  (the pools hold the look-alike characters the two runtimes may fold differently)

from __future__ import annotations

import random
from typing import Any, Final

HELD: Final = ("hunter2-held", "«held»")
TEAMS: Final = [{"id": "t1", "members": ["team@x.test", "m@x.test"]}, {"id": "t2", "members": ["second@x.test"]}]


def _who(
    id_: str, email: str | None, admin: bool = False, kind: str = "person", workspace: str = "ws_parity"
) -> dict[str, Any]:
    return {"workspaceId": workspace, "kind": kind, "id": id_, "email": email, "admin": admin}


ADMIN: Final = _who("owner", None, True, "owner")
ADA: Final = _who("p:ada", "ada@x.test", True)
STEWARD: Final = _who("p:steward", "steward@x.test")
TEAMMATE: Final = _who("p:team", "team@x.test")
APPROVER: Final = _who("p:approver", "approver@x.test")
SECOND: Final = _who("p:second", "second@x.test")
MEMBER: Final = _who("p:m", "m2@x.test")
PRINCIPALS: Final = [
    ADMIN, ADA, STEWARD, TEAMMATE, APPROVER, SECOND, MEMBER,
    _who("system:sweep", None, True, "system"), _who("owner", None, True, "owner", "ws_other"),
    _who("p:blank", ""), _who("owner", None, False, "owner"), _who("p:ada", "ada@x.test", False),
]  # fmt: skip

LONG: Final = [
    "a" * 299 + "\U0001f600b",
    "x" * 199 + "\U0001f600\U0001f600",
    "q" * 79 + "\U0001f600",
    "w" * 599 + "\U0001f600",
    "y" * 399 + "\U0001f600",
    "z" * 4200,
]
TEXTS: Final = [
    "", " ", "lift", " Lift ", "LIFT", "İstanbul visits", "straße", "ΟΔΟΣ", "عيادة", "1 = Queued", "he said \"no\"", "a|b", "%_",
    f"the key is {HELD[0]} today", f"{'p' * 290}{HELD[0]}", f"{HELD[0]}", "nul\u0000byte", "lone \ud800 half", "﻿bom ", " sep", *LONG,
]  # fmt: skip
SUBJECTS: Final = [
    "lift",
    " Lift ",
    "LIFT",
    "İ",
    "ΟΔΟΣ",
    "dbo.vw_Daily.Status",
    f"about {HELD[0]}",
    LONG[0],
    LONG[2],
    "a|b",
]
TYPES: Final = ("unknown_term", "coded_values", "metric_definition", "time_basis", "deduplication", "conflict")
ASKED: Final = [
    "how many lifts?",
    "lifts today",
    f"lifts of {HELD[0]}",
    "",
    "q3",
    "q4",
    "q5",
    "q6",
    LONG[0],
    "كم عدد الرفعات",
]


class _Random(random.Random):
    def maybe(self, chance: float, value: Any) -> dict[str, Any] | None:
        return value if self.random() < chance else None

    def some(self, chance: float, **entries: Any) -> dict[str, Any]:
        """Each entry kept with `chance`."""
        return {key: value for key, value in entries.items() if self.random() < chance}


def _junk(rng: _Random) -> Any:
    return rng.choice([None, True, False, 0, 1, -1, 2.5, 4000, "", "x", [], {}, ["x"], {"a": 1}, "x" * 300])


def _spoiled(rng: _Random, value: dict[str, Any]) -> Any:
    """A value with one thing wrong or odd about it."""
    out = dict(value)
    roll = rng.randrange(6)
    if roll == 0:
        return _junk(rng)
    if roll == 1:
        out[rng.choice(["extra", "2", "10", "__proto__", "constructor"])] = _junk(rng)
        if rng.random() < 0.5:
            out["zz"] = 1
    elif roll == 2 and out:
        del out[rng.choice(list(out))]
    elif roll in (3, 4) and out:
        out[rng.choice(list(out))] = _junk(rng)
    elif out:
        name = rng.choice(list(out))
        if isinstance(out[name], dict):
            out[name] = _spoiled(rng, out[name])
        elif isinstance(out[name], list):
            out[name] = [*out[name], _junk(rng)] * rng.choice([1, 20])
        else:
            out[name] = _junk(rng)
    return out


def _audience(rng: _Random) -> dict[str, Any]:
    people = [
        "owner", "OWNER", " Steward@X.test ", "steward@x.test", "approver@x.test", "second@x.test", "bad", "a@b", "a..b@x.test",
        ".a@x.test", "a.@x.test", "a'+_-@x-y.co.uk", "é@x.test", "a@x.t1", "a@-x.test", "ǅ@x.test", "K@x.test", "x" * 250 + "@x.test", "",
    ]  # fmt: skip
    teams = ["t1", "t2", "T1", "a-b_c", "bad id", "é", "", "x" * 80, "x" * 81]
    sound = rng.random() < 0.75
    return {
        "everyone": rng.random() < 0.1,
        "teams": [rng.choice(teams[:4] if sound else teams) for _ in range(rng.choice([0, 0, 1, 2, 3] if sound else [1, 33]))],
        "people": [rng.choice(people[:6] if sound else people) for _ in range(rng.choice([0, 0, 1, 2, 4] if sound else [1, 3, 501]))],
    }  # fmt: skip


def _roles_input(rng: _Random) -> Any:
    value = {"stewards": _audience(rng), "approvers": _audience(rng), **rng.some(0.5, fourEyes=rng.random() < 0.5)}
    return _spoiled(rng, value) if rng.random() < 0.2 else value


def _filter(rng: _Random) -> dict[str, Any]:
    op = rng.choice(["eq", "neq", "in", "gt", "gte", "lt", "lte", "is_null", "not_null"])
    values = rng.choice(
        [[], ["1"], ["-1.5"], ["1.", ".5"], ["a"], ["1", "2"], ["١"], ["1\n"], ["v"] * 51, ["x" * 201], [""]]
    )
    if rng.random() < 0.5:
        values = [] if op in ("is_null", "not_null") else [rng.choice(["1", "-2", "3.25"])]
    return {
        "column": rng.choice(["State", " State ", "x" * 257, ""]) if rng.random() < 0.2 else "State",
        "op": op,
        **rng.some(0.9, values=values),
    }


def _transition(rng: _Random) -> dict[str, Any]:
    states = [["0"], ["1"], ["0", "0"], ["0", "2"], ["x" * 201], [""], [], [str(n) for n in range(21)]]
    return {
        "entity": "LatchID", "state": "State", "from": rng.choice(states[:4] if rng.random() < 0.7 else states),
        "to": rng.choice([["1"], ["3"], ["1", "3", "1"]] if rng.random() < 0.7 else states), "orderBy": " EventTime ",
        **rng.some(0.3, tieBreakers=rng.choice([[], ["EventID"], ["a"] * 5]), count=rng.choice(["transitions", "entities", "x"]),
                   duplicates=rng.choice(["collapse", "keep"]), missingPrevious=rng.choice(["exclude", "count"]),
                   lookbackDays=rng.choice([0, 30, 3660, 3661, -1, 1.5, 2**60]), withinSeconds=rng.choice([1, 0, 31_622_400, 31_622_401])),
    }  # fmt: skip


def _answer_input(rng: _Random) -> Any:
    kind = rng.choice(["definition"] * 6 + ["option"] * 3 + ["unknown", "ask_owner", "skip"])
    value: dict[str, Any] = {"kind": kind}
    value |= rng.some(
        0.5,
        text=rng.choice(
            [
                "",
                "  one lift is a 0 -> 1 change ",
                f"it is {HELD[0]}",
                f"{'t' * 3995}{HELD[0]}"[:4000],
                "x" * 4001,
                *TEXTS[:12],
                LONG[3],
            ]
        ),
    )
    value |= rng.some(
        0.25,
        idempotencyKey=rng.choice(
            ["k1", "k2", "k.3:-_", "bad key", "é", "k" * 121, ""] if rng.random() < 0.3 else ["k1", "k2"]
        ),
    )
    value |= rng.some(0.1, optionId=rng.choice(["row", "distinct", "x" * 257]))
    value |= rng.some(
        0.15,
        values=rng.choice(
            [
                {"3": "Delivered", "1": "", "b": "x"},
                {"k" * 201: "v"},
                {"k": "v" * 201},
                {"__proto__": "a", "z": "b", "2": "c"},
                {},
                {"1" * 201: "v"},
                {"a": 1},
            ]
        ),
    )
    metric = rng.some(0.35, id=rng.choice(["lifts", "Lifts", "l" * 65, "l_1\n"]), name=rng.choice([" Lifts ", "", "n" * 101, "Lifts"]), object="dbo.vw_L",
                      aggregation=rng.choice(["count", "sum", "transition_count", "median"]), column="State",
                      filters=[_filter(rng) for _ in range(rng.choice([0, 1, 2, 11]))], numerator="a", denominator="b" * 65,
                      synonyms=rng.choice([[" lift "], [""], ["s"] * 31]), transition=_transition(rng), unit=" lifts ", nullHandling="zero")  # fmt: skip
    value |= rng.some(0.25, metric=metric)
    value |= rng.some(0.1, object=rng.choice(["dbo.vw_L", " ", "o" * 257]))
    value |= rng.some(
        0.1, concept=rng.some(0.6, name=" Lift ", description=rng.choice(["d", "d" * 1001]), synonyms=["up"])
    )
    value |= rng.some(0.08, missingSource=rng.choice([" no source ", "", "m" * 501]))
    value |= rng.some(
        0.08,
        time={
            "column": "EventTime",
            "storedAs": rng.choice(["utc", "local", "x"]),
            "timezone": rng.choice(["Asia/Amman", "", "z" * 65]),
        },
    )
    if rng.random() < 0.5:
        value = {key: value[key] for key in rng.sample(list(value), len(value))}
    return _spoiled(rng, value) if rng.random() < 0.07 else value


def _reading(rng: _Random) -> dict[str, Any]:
    status = rng.choice(["valid"] * 5 + ["incomplete"] * 2 + ["invalid"])
    drafts = []
    for _ in range(rng.choice([0, 1, 1, 2, 3]) if status == "valid" else rng.choice([0, 1])):
        body = rng.some(
            0.4,
            connectorId="c-draft",
            object=rng.choice(["dbo.vw_Draft", None]),
            metric=rng.choice([{"object": "dbo.vw_M"}, {}, {"object": None}]),
        )
        drafts.append(
            {
                "kind": rng.choice(["concept", "mapping", "metric"]),
                "body": body,
                "summary": rng.choice(["a lift", "s" * 399 + "\U0001f600", ""]),
            }
        )
    return {
        "status": status, "drafts": drafts, "issues": rng.choice([[], ["first"], ["one", "two"]]),
        **rng.some(0.5, followUp=rng.choice(["Which column?", ""])),
        **rng.some(0.35, transition={"object": "dbo.vw_L", "rule": {"entity": "LatchID"}}), "reader": "patterns",
    }  # fmt: skip


def _script(rng: _Random) -> dict[str, Any]:
    context = {"connectorId": "c1", "objects": []} if rng.random() < 0.92 else None
    return {
        "context": context, "readings": [_reading(rng), _reading(rng)],
        "check": {"evidence": rng.choice([None, {"kind": "validation", "id": "v1", "note": "checked"}]), "issues": rng.choice([[], ["check says"]]),
                  **rng.some(0.25, followUp=rng.choice(["Which order?", ""]))},
        "source": rng.choice([[], [{"kind": "schema_snapshot", "id": "snap", "note": "s"}]]),
        "proposed": [rng.choice(["pending_approval", "pending_approval", "proposed", "approved", "blocked"]) for _ in range(3)],
        **rng.some(0.12, throws={"dep": "registry.propose", "at": rng.choice([1, 1, 2])}),
    }  # fmt: skip


def _open_input(rng: _Random) -> dict[str, Any]:
    context = rng.some(0.6, connectorId=rng.choice(["c1", "c2"]), object=rng.choice(["dbo.vw_L", "DBO.VW_L", "İ"]), column=rng.choice(["State", "state"]),
                       values=[{"value": "1", "count": 2}], candidates=["a", "b"], askedQuestions=[rng.choice(ASKED[:5])], partial={"kind": "definition", "text": "kept", "metric": {"name": "n"}},
                       followUp="earlier?", evidence=[])  # fmt: skip
    if "partial" in context and rng.random() < 0.7:
        del context["partial"]
    return {
        "subject": rng.choice(SUBJECTS), "ambiguityType": "nonsense" if rng.random() < 0.02 else rng.choice(TYPES),
        "question": rng.choice(["What is a lift?", LONG[1], LONG[3], f"is {HELD[0]} it?"]), "why": rng.choice(["It changes counts.", LONG[4]]),
        **rng.some(0.3, conceptKey=rng.choice(["lift", None])), **rng.some(0.2, options=[{"id": str(n), "label": "l", "consequence": "c"} for n in range(rng.choice([0, 2, 14]))]),
        **({"context": context} if rng.random() < 0.85 else {}), **rng.some(0.4, runId=rng.choice(["ask_1", "onb_2", None, ""])),
        **rng.some(0.5, askedQuestion=rng.choice(ASKED)),
    }  # fmt: skip


def _pick(rng: _Random, of: str) -> dict[str, Any]:
    return {"of": of, "pick": rng.randrange(1000)}


def _who_may(rng: _Random, *likely: dict[str, Any]) -> dict[str, Any]:
    return rng.choice(likely) if rng.random() < 0.88 else rng.choice(PRINCIPALS)


def _clarification_op(rng: _Random) -> dict[str, Any]:
    explainers = (ADMIN, ADMIN, ADMIN, ADA, ADA, ADA, STEWARD, TEAMMATE, APPROVER)
    deciders = (ADMIN, ADMIN, ADMIN, ADA, ADA, APPROVER, SECOND)
    method = rng.choices(
        ["open", "answer", "resolveConflict", "decide", "cancel", "registryStatus", "sweep", "counts", "list", "get", "setAside"],
        [18, 34, 9, 12, 4, 7, 4, 2, 4, 3, 5],
    )[0]  # fmt: skip
    if method == "open":
        return {"method": method, "args": [_open_input(rng), rng.choice([*PRINCIPALS[:4], "system:onboarding"])]}
    if method == "answer":
        target: Any = (
            _pick(rng, rng.choice(["clr", "clr", "pending", "conflict"])) if rng.random() < 0.97 else "clr_none"
        )
        return {
            "method": method,
            "args": [target, _answer_input(rng), _who_may(rng, *explainers)],
            "script": _script(rng),
        }
    if method == "resolveConflict":
        answer: Any = _pick(rng, "ans") if rng.random() < 0.95 else "ans_none"
        return {
            "method": method,
            "args": [_pick(rng, rng.choice(["conflict"] * 6 + ["clr"])), answer, _who_may(rng, *deciders)],
            "script": _script(rng),
        }
    if method == "decide":
        args = [
            _pick(rng, rng.choice(["pending"] * 6 + ["clr", "conflict"])),
            rng.random() < 0.7,
            _who_may(rng, *deciders),
        ]
        script = _script(rng)
        if rng.random() < 0.15:
            script["throws"] = {"dep": "registry.decide", "at": rng.choice([1, 1, 2])}
        return {"method": method, "args": [*args, *(["looks right"] if rng.random() < 0.4 else [])], "script": script}
    if method == "cancel":
        return {"method": method, "args": [_pick(rng, "clr"), _who_may(rng, *explainers)]}
    if method == "registryStatus":
        status = rng.choice(
            ["approved", "approved", "rejected", "deprecated", "blocked", "superseded", "stale", "pending_approval"]
        )
        return {"method": method, "args": [_pick(rng, "def"), status]}
    if method == "list":
        wanted = rng.some(
            0.4,
            status=rng.choice(["open", ["open", "conflict"], []]),
            runId=rng.choice(["ask_1", ""]),
            limit=rng.choice([0, 1, 3, 501, -1]),
        )
        return {"method": method, "args": [wanted] if rng.random() < 0.9 else []}
    if method == "get":
        return {"method": method, "args": [_pick(rng, "clr") if rng.random() < 0.9 else "clr_none"]}
    if method == "setAside":
        return {"method": method, "args": [_open_input(rng)]}
    return {"method": method, "args": []}


def _flow(rng: _Random) -> list[dict[str, Any]]:
    """One question taken through what random operations seldom line up: an incomplete answer completed, a second
    person's different answer, the conflict settled, and the decision."""
    last = {"of": "last", "pick": 0}
    deciders = (ADMIN, ADA)
    opened = _open_input(rng) | {"subject": f"flow {rng.randrange(10_000)}", "ambiguityType": "unknown_term"}
    ops: list[dict[str, Any]] = [{"method": "open", "args": [opened, ADMIN]}]

    def answer(who: dict[str, Any], statuses: tuple[str, ...], text: str) -> dict[str, Any]:
        readings = [_reading(rng) | {"status": status} for status in statuses]
        script = _script(rng) | {"context": {"connectorId": "c1", "objects": []}, "readings": readings}
        script.pop("throws", None)
        metric = rng.some(0.5, name=rng.choice(["Lifts", "Ups"]), unit="u", column="State")
        given = {"kind": "definition", "text": text, **({"metric": metric} if rng.random() < 0.6 else {})}
        return {"method": "answer", "args": [last, given, who], "script": script}

    if rng.random() < 0.5:
        ops.append(answer(ADMIN, ("incomplete", "incomplete"), "first half"))
        ops.append(answer(rng.choice(deciders), ("invalid", rng.choice(["valid", "incomplete"])), f"second {HELD[0]}"))
    ops.append(answer(ADMIN, ("valid", "valid"), "one way"))
    if rng.random() < 0.3:
        ops.append(answer(ADMIN, ("valid", "valid"), "revised"))
    ops.append(answer(ADA, ("valid", "valid"), "another way"))
    if rng.random() < 0.4:
        ops.append(answer(ADMIN, ("valid", "valid"), "a third way"))
    if rng.random() < 0.2:
        ops.append({"method": "cancel", "args": [last, ADMIN]})
    script = _script(rng)
    script["readings"][0]["status"] = rng.choice(["valid"] * 6 + ["incomplete"])
    if rng.random() < 0.2:
        script["throws"] = {"dep": "registry.propose", "at": 1}
    chosen = {"of": "ans", "pick": rng.randrange(1000)}
    ops.append({"method": "resolveConflict", "args": [last, chosen, rng.choice(deciders)], "script": script})
    for _ in range(rng.choice([0, 1, 1, 2])):
        approve = rng.random() < 0.7
        script = _script(rng)
        script.pop("throws", None)
        if rng.random() < 0.4:
            script["throws"] = {"dep": "registry.decide", "at": rng.choice([1, 2, 2])}
        ops.append({"method": "decide", "args": [last, approve, rng.choice(deciders)], "script": script})
    ops.append({"method": "cancel", "args": [last, ADMIN]})
    return [{"target": "clarifications", **op} for op in ops]


def _repeat_flow(rng: _Random) -> list[dict[str, Any]]:
    """One question asked again and again (its newest examples are kept, its first run stays), then set aside, and
    asked about before and after the time it is set aside for."""
    subject = f"{'s' * rng.choice([0, 292, 296])}{HELD[0]} {rng.randrange(10_000)}"
    opened = _open_input(rng) | {"subject": subject, "ambiguityType": "unknown_term", "context": {"connectorId": "c1"}}
    ops = [
        {"method": "open", "args": [opened | {"askedQuestion": f"example {number}", "runId": f"ask_{number}"}, ADMIN]}
        for number in range(rng.choice([2, 7, 9]))
    ]
    skip = {"kind": rng.choice(["skip", "unknown"])}
    ops.append({"method": "answer", "args": [{"of": "last", "pick": 0}, skip, ADMIN], "script": _script(rng)})
    ops.append({"method": "setAside", "args": [opened]})
    ops.append({"method": "setAside", "args": [opened], "jump": rng.choice([29, 31]) * 86_400_000})
    # Past every date: only an open question expires, so one set aside stays set aside.
    ops.append({"method": "sweep", "args": [], "jump": 91 * 86_400_000})
    return [{"target": "clarifications", **op} for op in ops]


def _retention() -> dict[str, Any]:
    """A run in each status, dated in the past and the future, swept before and after each limit."""
    statuses = (
        "running",
        "completed",
        "needs_clarification",
        "pending_approval",
        "blocked",
        "failed",
        "cancelled",
        "expired",
    )
    day, start = 86_400_000, 1_700_000_000_000
    ops: list[dict[str, Any]] = []
    for expires in (start + 1, start + 1000 * day, None):
        for status in statuses:
            ops.append({"now": start, "method": "create", "args": [{"kind": "analytics", "actor": ADMIN}]})
            run = {"of": "last_run", "pick": 0}
            ops.append({"now": start, "method": "update", "args": [run, {"status": status, "expiresAt": expires}]})
    for days in (0, 1, 91, 179, 181, 362, 1001):
        ops.append({"now": start + days * day, "method": "sweep", "args": []})
    return {"teams": TEAMS, "checks": True, "evidence": True, "ops": [{"target": "runs", **op} for op in ops]}


def _long_lists() -> dict[str, Any]:
    """More runs and questions than a list answers at most."""
    ops: list[dict[str, Any]] = []
    for _ in range(205):
        ops.append({"target": "runs", "method": "create", "args": [{"kind": "analytics", "actor": ADMIN}]})
    for number in range(505):
        given = {"subject": f"n{number}", "ambiguityType": "unknown_term", "question": "q", "why": "w"}
        ops.append({"target": "clarifications", "method": "open", "args": [given, "system:onboarding"]})
    for limit in (200, 201, 1000):
        ops.append({"target": "runs", "method": "list", "args": [{"limit": limit}]})
    for limit in (500, 501, 1000):
        ops.append({"target": "clarifications", "method": "list", "args": [{"limit": limit}]})
    ops.append({"target": "runs", "method": "list", "args": []})
    ops.append({"target": "clarifications", "method": "list", "args": []})
    clocked = [{"now": 1_700_000_000_000 + index, **op} for index, op in enumerate(ops)]
    return {"teams": TEAMS, "checks": True, "evidence": True, "quiet": True, "ops": clocked}


def _run_op(rng: _Random) -> dict[str, Any]:
    method = rng.choices(["create", "update", "measure", "sweep", "list", "get", "actorOf"], [22, 30, 18, 9, 12, 5, 4])[
        0
    ]
    run: Any = _pick(rng, "run") if rng.random() < 0.95 else "ask_none"
    if method == "create":
        given = {"kind": rng.choice(["onboarding", "analytics"]), "actor": rng.choice(PRINCIPALS),
                 **rng.some(0.4, connectorId=rng.choice(["c1", None]), objects=rng.choice([["dbo.a", "é"], [], None]), mappingSetId=rng.choice(["m1", None]),
                            idempotencyKey=rng.choice(["i1", "i2", "i3", ""]))}  # fmt: skip
        return {"method": method, "args": [given]}
    if method == "update":
        fields = rng.some(0.45, status=rng.choice(["running", "completed", "needs_clarification", "pending_approval", "blocked", "failed", "cancelled", None]),
                          step=rng.choice(["plan", "", None]), summary=rng.choice([{}, {"reused": 1, "warnings": ["w"]}, {"proposed": 2.0, "2": 1, "1": 0}, None]),
                          error=rng.choice([None, {}, {"category": "c", "message": "m"}, 0, ""]), expiresAt=rng.choice([None, 0, 1, 2_000_000_000_000, 5_000_000_000_000]),
                          mappingSetId=rng.choice([None, "m2", ""]))  # fmt: skip
        return {"method": method, "args": [run, fields]}
    if method == "measure":
        model = rng.maybe(0.4, {"calls": rng.randrange(3), "promptTokens": rng.randrange(500), "outputTokens": 7})
        node = rng.choice(["plan", "compile", "execute", "10", "2"])
        ms = rng.choice([0, 1, 2.5, 3.5, -2.5, -0.4, 0.49999999999999994, 1234.5678])
        return {"method": method, "args": [run, node, ms, *([model] if model else [])]}
    if method == "list":
        wanted = rng.some(0.4, kind=rng.choice(["onboarding", "analytics", ""]), requestedBy=rng.choice(["owner", "ada@x.test", "", "system:sweep"]),
                          limit=rng.choice([0, 1, 5, 201, -1, None]))  # fmt: skip
        return {"method": method, "args": [wanted] if rng.random() < 0.9 else []}
    if method == "sweep":
        return {"method": method, "args": []}
    return {"method": method, "args": [run]}


def _roles_op(rng: _Random) -> dict[str, Any]:
    method = rng.choices(["save", "get", "roleFor", "can", "require"], [35, 8, 25, 10, 22])[0]
    if method == "save":
        return {
            "method": method,
            "args": [_roles_input(rng), rng.choice([ADMIN, ADA]) if rng.random() < 0.85 else rng.choice(PRINCIPALS)],
        }
    if method == "get":
        return {"method": method, "args": []}
    args: list[Any] = [rng.choice(PRINCIPALS), rng.choice(["answer", "approve", "manage"])]
    if method == "require":
        args.append({"kind": "clarification", "id": "clr_x"})
    return {"method": method, "args": args}


def scenarios(seed: int, count: int, length: int) -> list[dict[str, Any]]:
    rng = _Random(seed)
    out = []
    for index in range(count):
        ops: list[dict[str, Any]] = []
        clock = 1_700_000_000_000
        mix = [(8, 6, 86), (70, 5, 25), (10, 70, 20)][0 if index % 4 < 2 else index % 4 - 1]
        queued: list[dict[str, Any]] = []
        while len(ops) < length:
            clock += rng.choice(
                [0, 1, 1000, 1000, 3_600_000, 86_400_000, 8 * 86_400_000]
                if rng.random() < 0.97
                else [31 * 86_400_000, 91 * 86_400_000, 181 * 86_400_000]
            )
            if not queued and rng.random() < mix[2] / 1500:
                queued = (_flow if rng.random() < 0.75 else _repeat_flow)(rng)
            if queued:
                op = queued.pop(0)
                clock += op.pop("jump", 0)
            else:
                target = rng.choices(["runs", "roles", "clarifications"], mix)[0]
                make = {"runs": _run_op, "roles": _roles_op, "clarifications": _clarification_op}[target]
                op = {"target": target, **make(rng)}
            ops.append({"now": clock, **op})
        out.append({"teams": TEAMS, "checks": index % 5 != 4, "evidence": index % 7 != 6, "ops": ops})
    return [*out, _retention(), _long_lists()]


# ---- ambiguity, readiness, names, schemas -------------------------------------------------------------------------

COLUMNS: Final = [
    "Status", "StateCode", "state_code", "ClinicID", "clinic_id", "VisitDate", "visitdate", "ID", "İd", "KeyID", "patientId", "appointment_key",
    "HTTPStatusCode", "XMLID", "ABCDef", "a1B", "ſtate", "KEY", "paıd", "Level", "types", "Name", "Total", "latch_id", "LatchID", "No", "EventTime", "visit_no", "ıd", "Cod", "عيادة", "idx",
]  # fmt: skip
SQL_TYPES: Final = [
    "int",
    "bit",
    "BIT",
    "Bit",
    "date",
    "DateTime",
    "datetime2",
    "SMALLDATETIME",
    "datetimeoffset",
    "datetıme",
    "ſmalldatetime",
    "date\n",
    "timestamp",
    "nvarchar",
    "varchar",
    "BigInt",
]
VALUES: Final = [
    "(null)",
    "0",
    "1",
    "2",
    "A",
    "B",
    "X12",
    "ABC1",
    "ABCD1",
    "no_show",
    "Cardiology",
    "عيادة",
    "عي",
    "AB",
    "abc",
    "Ab1",
    "é́",
    "Q١",
    "A1\n",
    "",
    "ǅǅǅ",
    "a1b2c3",
]
OBJECT_NAMES: Final = [
    "dbo.vw_Latch",
    "[dbo].[vw_Latch]",
    "vw_Latch",
    "dbo.v_Visits",
    "dbo.ci_clinic",
    "sales.Orders",
    "dbo.vwvw_x",
    "dbo.Appointments",
    "dbo.İstanbul",
]


def _catalog(rng: _Random, name: str, columns: list[str]) -> dict[str, Any] | None:
    if rng.random() < 0.35:
        return None
    other = rng.choice([name, name.upper(), "dbo.other", rng.choice(OBJECT_NAMES)])
    mapped = {"name": other, **rng.some(0.4, time={"column": "VisitDate"}, grain=rng.choice(["one row", ""]))}
    return {"objects": [mapped] if rng.random() < 0.8 else []} | rng.some(
        0.7,
        statusMappings=[{"object": other, "column": rng.choice(columns).upper(), "values": {rng.choice(VALUES): rng.choice(["word", " ", ""]) for _ in range(3)}}],
        values=[{"object": other, "column": rng.choice(columns), "canonical": value, "aliases": rng.choice([[], [value.upper()], ["word"], [value, "x"]])} for value in rng.sample(VALUES, 4)],
        metrics=[{"name": rng.choice(["Lifts", "NO SHOW rate", "Visits"])}],
    )  # fmt: skip


def ambiguity(seed: int, count: int) -> list[dict[str, Any]]:
    rng = _Random(seed)
    out = []
    for _ in range(count):
        name = rng.choice(OBJECT_NAMES)
        columns = rng.sample(COLUMNS, rng.randrange(1, 7))
        profiles = []
        for column in [*columns, rng.choice(COLUMNS)]:
            if rng.random() < 0.25:
                continue
            top = [
                {"value": rng.choice(VALUES), "count": rng.randrange(9)}
                for _ in range(rng.choice([0, 1, 1, 3, 6, 13, 31]))
            ]
            profiles.append({
                "column": rng.choice([column, column.upper()]), "strategy": rng.choice(["identifier", "identifier", "numeric", "schema_only", "categorical", "temporal"]),
                "sampled": rng.choice([0, 10, 1000]),
                **rng.some(0.75, topValues=top), **rng.some(0.4, coded=rng.random() < 0.7), **rng.some(0.5, duplicates=rng.choice([0, 3, 7])),
            })  # fmt: skip
        proposal = None
        if rng.random() < 0.6:
            value = {
                "columns": [{"name": rng.choice([column, column.lower()]), **rng.some(0.6, description=rng.choice(["says", ""]), synonyms=["s"])} for column in rng.sample(columns, rng.randrange(len(columns) + 1))],
                "candidateMetrics": [{
                    "name": rng.choice(["Lifts", "No show rate", "visits", "Other"]), "description": "d", "aggregation": rng.choice(["count", "sum"]),
                    "column": rng.choice([None, "Total", ""]), "filterColumn": rng.choice([None, "", rng.choice(columns)]), "filterValues": rng.choice([[], ["1"], ["1", "2"]]),
                    **rng.some(0.75, needsClarification=rng.choice(["Nobody said.", ""])),
                } for _ in range(rng.choice([0, 1, 2, 5]))],
            }  # fmt: skip
            proposal = {"id": "p1", "model": "m", "value": value}
        out.append({
            "tenantId": "t", "connectorId": "c1", "fingerprint": rng.choice(["f1", "f2"]),
            "object": {"name": name, "type": "view", "columns": [{"name": column, "type": rng.choice(SQL_TYPES), **rng.some(0.2, description=rng.choice(["from the database", ""]))} for column in columns]},
            "profiles": profiles, "catalog": _catalog(rng, name, columns), **({"proposal": proposal} if rng.random() < 0.9 else {}),
            "evidence": [{"kind": "profile", "id": "e", "note": "n"}], "runId": rng.choice([None, "onb_1"]), "now": 1_700_000_000_000,
        })  # fmt: skip
    return out


def relationships(seed: int, count: int) -> list[list[dict[str, Any]]]:
    rng = _Random(seed)
    pool = [*COLUMNS, "aid", "Kid", "bkey", "zCODE", "ab\U0001f600id", "xıd", "xKey"]
    out = [
        [{"name": f"dbo.o{number}", "columns": [{"name": rng.choice(pool), "type": rng.choice(["int", "INT", "bigint"])} for _ in range(rng.randrange(0, 6))]} for number in range(rng.randrange(0, 7))]
        for _ in range(count)
    ]  # fmt: skip
    out.append(
        [
            {
                "name": f"dbo.o{number}",
                "columns": [{"name": "SameID", "type": "int"}, {"name": "OtherKey", "type": "int"}],
            }
            for number in range(25)
        ]
    )
    return out


def readiness(seed: int, count: int) -> list[dict[str, Any]]:
    rng = _Random(seed)
    columns = ["LatchID", "State", "EventTime", "Site", "Total"]
    out = []
    for _ in range(count):
        view = rng.choice(["dbo.vw_Latch", "[dbo].[vw_Latch]", "vw_Latch"])
        catalog_columns = [
            {"name": rng.choice([name, name.upper()]), **rng.some(0.5, type=rng.choice(["int", "INT", "bigint", ""]))}
            for name in columns
            if rng.random() < 0.9
        ]

        def metric(identity: str, rng: _Random = rng, view: str = view) -> dict[str, Any]:
            governed = rng.maybe(0.5, {"definitionId": rng.choice(["d1", "d2"]), "version": rng.choice([1, 1, 2])})
            return {
                "id": identity, "name": f"Metric {identity}", "object": rng.choice([view, view, "dbo.gone"]),
                "aggregation": rng.choice(["count", "count", "count_distinct", "sum", "avg", "ratio", "transition_count"]),
                **rng.some(0.6, column=rng.choice(["Total", "total", "Missing", ""])), **rng.some(0.3, filters=[{"column": rng.choice(columns)}]),
                **rng.some(0.4, transition={"entity": "LatchID", "state": "State", "orderBy": "EventTime", **rng.some(0.5, tieBreakers=["Site"])}),
                **rng.some(0.7, numerator=rng.choice(["a", "b", "none", ""]), denominator=rng.choice(["a", "b"])), **({"governed": governed} if governed else {}),
            }  # fmt: skip

        metrics = [metric(identity) for identity in ("m", "a", "b")]
        definitions = {}
        for identity in ("d1", "d2"):

            def version(status: str, rng: _Random = rng, view: str = view) -> dict[str, Any]:
                return {"status": status, "version": rng.choice([1, 2]), "body": {"metric": {"object": rng.choice([view, view, "dbo.other"])}},
                        **rng.some(0.6, staleReason="State is gone"),
                        **rng.some(0.6, signature={rng.choice([name, name.lower()]): rng.choice(["int null", "int not null", "bigint null", ""]) for name in rng.sample(columns, 3)})}  # fmt: skip

            statuses = ["proposed", "pending_approval", "stale", "deprecated", "rejected", "superseded"]
            definitions[identity] = {
                **({"approved": version("approved")} if rng.random() < 0.6 else rng.choice([{}, {"approved": None}])),
                **rng.some(0.7, latest=version(rng.choice(statuses))),
                "versions": [version(rng.choice(statuses)) for _ in range(rng.choice([0, 0, 1, 3]))],
            }  # fmt: skip
        live = [
            {"name": name, "type": rng.choice(["int", "INT", "bigint"]), "nullable": rng.random() < 0.8}
            for name in columns if rng.random() < 0.92
        ]  # fmt: skip
        out.append({
            "catalog": {"name": "Plant", "mappingSetId": "ms", "definition": {
                "objects": [{"name": view, "columns": catalog_columns, **rng.some(0.5, time={"column": rng.choice(["EventTime", "Gone", "state"])})}] if rng.random() < 0.95 else [],
                **({"metrics": metrics} if rng.random() < 0.97 else {}),
            }},
            "metricId": rng.choice(["m", "m", "m", "a", "zz"]), "timed": rng.random() < 0.5,
            "mappingSet": rng.choice([{"connectorId": "c1"}, {"connectorId": "c1"}, None]),
            "snapshot": rng.choice([None, {"objects": [{"name": rng.choice([view, "DBO.VW_LATCH", "dbo.else"]), "columns": live}]}]),
            "definitions": definitions,
        })  # fmt: skip
    return out


def names(seed: int, count: int) -> list[str]:
    rng = _Random(seed)
    alphabet = [
        "a",
        "b",
        "z",
        "A",
        "B",
        "Z",
        "1",
        "9",
        "_",
        " ",
        "-",
        "İ",
        "ß",
        "É",
        "é",
        "Σ",
        "ſ",
        "K",
        "١",
        "\n",
        "ID",
        "Id",
        "😀",
        "ǅ",
    ]
    return [*COLUMNS, *("".join(rng.choice(alphabet) for _ in range(rng.randrange(0, 14))) for _ in range(count))]


def values(seed: int, count: int) -> list[str]:
    rng = _Random(seed)
    alphabet = ["a", "B", "Z", "1", "٢", "_", "-", "é", "́", "ع", "中", "ǅ", "\n", "𝔸", " ", "²"]
    return [*VALUES, *("".join(rng.choice(alphabet) for _ in range(rng.randrange(0, 8))) for _ in range(count))]


def schemas(seed: int, count: int) -> list[dict[str, Any]]:
    rng = _Random(seed)
    make = {"audience": _audience, "filter": _filter, "transition": _transition}
    out = []
    for _ in range(count):
        schema = rng.choice(list(make))
        value: Any = make[schema](rng)
        for _spoil in range(rng.choice([0, 0, 1, 2])):
            if isinstance(value, dict):
                value = _spoiled(rng, value)
        out.append({"schema": schema, "value": value})
    return out

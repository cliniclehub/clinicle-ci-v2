"""The seeded inputs of test_semantic_replay.py's function checks: explanations for the interpreter, columns for the
strategy rules, names for the keys, catalogs for `validateSemantics` and definitions for the registry. Synthetic data
only."""

# ruff: noqa: RUF001  (the pools hold the look-alike characters the two runtimes may fold differently)

from __future__ import annotations

import random
from typing import Any, Final

HELD: Final = ("hunter2-held", "held-mask")
VIEWS: Final = ("dbo.vw_LatchHistory", "dbo.vw_Messages", "dbo.vw_Invoices", "sales.Orders", "Plain")
COLUMNS: Final = (
    "EventID", "LatchID", "EventTime", "State", "state code", "Site", "Status", "MessageID", "CreatedAt",
    "DeliveredAt", "CostJod", "Channel", "TaxAmount", "InvoiceDate", "Amount", "WaitMinutes", "PatientId",
    "tenant_id", "straße", "İd", "ΟΔΟΣ", "ſtate", "KeyK", "a", "id", "order", "𝔘nit",
)  # fmt: skip
TYPES: Final = (
    "int", "bigint", "BIT", "decimal", "nvarchar", "varchar", "datetime2", "date", "DateTime", "datetimeoffset",
    "time", "uniqueidentifier", "money", "float", "xml", "timestamp", "char",
)  # fmt: skip
PHRASES: Final = (
    "One completed lift corresponds to a 0 → 1 transition for a particular LatchID.", "a lift is when State goes",
    "from zero to one", "from 0 to 1", "from closed to open", "changes from constructor to toString", "0 -> 1", "1=>0",
    "0 ➔ 1", "0 ⟶ 1", "ينتقل من صفر الى واحد", "from صفر to خمسة", "per LatchID", "for each latch id", "every Site",
    "ordered by EventID", "tie-breaker EventID", "tiebreaker is event id", "order by State", "then by EventTime",
    "no tie-breaker", "within 30 minutes", "within 2hours", "within 0 days", "WITHIN 5 ſECONDS", "distinct", "unique",
    "different latches", "1 = Queued, 2 = Sent; 3 means Delivered", "status 4 is Lost", "code: 'x' -> \"Y\".",
    "value 5 stands for  Five  ", "٣ يعني وصلت", "__proto__ = a", "constructor = C", "10 = ten\n2 = two",
    "rows where Status = 3", "where Channel is SMS and Status equals 3", "count", "number of", "how many rows",
    "sum of CostJod", "total TaxAmount", "average WaitMinutes", "mean Amount", "عدد", "مجموع CostJod",
    "متوسط Amount", "الفريدة MessageID", "a distinct MessageID", "each row", "one row", "unique", "once", "single",
    "several", "repeat", "many", "more than one", "duplicate", "stored in UTC", "in local time", "Asia/Amman",
    "Europe/Paris_X", "utc", "LOCAL", "we do not record tax paid", "never captured", "not in this view",
    "missing from the data", "isn't available", "لا يوجد مصدر", "غير متاح", "no column", "  ", "\n\n",
    "\u00a0", "\u2028", "\ufeff", "straße = ΟΔΟΣ", "İstanbul is a site", "the Completed Lift is one change",
    "A churned customer means they left", "each 𝔘nit happens once", "id", "state", "state code", "latch",
    "event time", "cost jod", "hunter2-held", "CostJod hunter2-held means x", "word " * 60, "x" * 70,
)  # fmt: skip
NAMES: Final = (
    "Completed lift", "lifts", "series", "s", "S", "ſ", "ss", "gas", "KPI", "𝔘nits", "İlk", "straße", "ǅ", "", " ", "9 lives",
    "___", "ﬁle", "name with a very long tail " * 4,
)  # fmt: skip


def _text(rng: random.Random, most: int = 5) -> str:
    joins = (" ", " ", " ", ", ", "; ", "\n", ". ", "")
    return "".join(rng.choice(PHRASES) + rng.choice(joins) for _ in range(rng.randrange(most))) + rng.choice(
        ("", *PHRASES)
    )


def _some(rng: random.Random, chance: float, **entries: Any) -> dict[str, Any]:
    return {key: value for key, value in entries.items() if rng.random() < chance}


def _object(rng: random.Random, name: str) -> dict[str, Any]:
    columns = rng.sample(COLUMNS, rng.choice([1, 2, 3, 5, 7]))
    return {"name": name, "type": "view", "columns": [
        {"name": column, "type": rng.choice(TYPES), **_some(rng, 0.3, maxLength=rng.choice([-1, 20, 101, None])),
         **_some(rng, 0.2, description=rng.choice(["d", ""])), **_some(rng, 0.3, nullable=rng.random() < 0.5)}
        for column in columns
    ]}  # fmt: skip


def _profiles(rng: random.Random, obj: dict[str, Any]) -> list[Any]:
    pools = (["0", "1"], ["1", "2", "3"], ["SMS", "Email"], ["closed", "open"], ["constructor", "1"], ["zero", "one"],
             ["صفر", "واحد"], [], [str(n) for n in range(15)])  # fmt: skip
    return [
        {"column": column["name"] if rng.random() < 0.9 else column["name"].upper(),
         **_some(rng, 0.85, topValues=[{"value": value, "count": 1} for value in rng.choice(pools)])}
        for column in obj["columns"] if rng.random() < 0.8
    ]  # fmt: skip


def _filter(rng: random.Random, columns: list[str]) -> dict[str, Any]:
    return {"column": rng.choice([*columns, "Missing"]) if columns else "Missing",
            "op": rng.choice(["eq", "neq", "in", "gte", "not_null", "is_null"]),
            "values": rng.choice([[], ["1"], ["sms"], ["OPEN", "0"], ["zzz"]])}  # fmt: skip


def _time(rng: random.Random, columns: list[str]) -> dict[str, Any]:
    return {"column": rng.choice([*columns, "Missing"]), "storedAs": rng.choice(["utc", "local"]),
            "timezone": rng.choice(["UTC", "Asia/Amman"])}  # fmt: skip


def interpretations(seed: int, count: int) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    out: list[dict[str, Any]] = []
    for _ in range(count):
        names = rng.sample(VIEWS, rng.choice([0, 1, 1, 2, 3]))
        objects = [_object(rng, name) for name in names]
        columns = [column["name"] for obj in objects for column in obj["columns"]]
        views = {
            obj["name"]: {"profiles": _profiles(rng, obj), **_some(rng, 0.2, mapped={
                "name": obj["name"], "columns": [], **_some(rng, 0.8, time=_time(rng, columns)),
            })} for obj in objects
        }  # fmt: skip
        kind = rng.choice(["unknown_term"] * 5 + ["metric_definition", "coded_values", "time_basis", "deduplication",
                                                  "calculation_rule"])  # fmt: skip
        view = rng.choice([*names, "dbo.vw_Gone"]) if names else "dbo.vw_Gone"
        asked = {
            "ambiguityType": kind, "subject": rng.choice([*NAMES, "completed lifts", "delivered messages"]),
            "conceptKey": rng.choice([None, None, "kept_key"]),
            "options": [{"id": rng.choice([*columns, "row"]) if columns else "row", "label": "L"}
                        for _ in range(rng.randrange(3))],
            "context": {
                **_some(rng, 0.7 if kind != "unknown_term" else 0.2, object=rng.choice([view, view.upper()])),
                **_some(rng, 0.7, column=rng.choice([*columns, "Missing"]) if columns else "Missing"),
                **_some(rng, 0.6, values=[{"value": value, "count": 1}
                                          for value in rng.sample(["1", "2", "3", "x", "X", "SMS", "10"], rng.randrange(5))]),
                **_some(rng, 0.2, candidates=rng.sample(VIEWS, rng.randrange(3))),
            },
        }  # fmt: skip
        given: dict[str, Any] = {"kind": "definition"}
        given |= _some(rng, 0.85, text=_text(rng))
        given |= _some(rng, 0.2, optionId=rng.choice(["row", "distinct", *(columns or ["x"])]))
        given |= _some(rng, 0.12, values=rng.choice([{"1": "Queued", "3": " Done "}, {"x": "unknown", "2": "??"},
                                                     {"10": "ten", "2": "two", "z": "N/A"}, {}]))  # fmt: skip
        given |= _some(rng, 0.1, object=rng.choice([*names, "Latchhistory", "vw_messages", "nothing"]))
        given |= _some(rng, 0.1, missingSource=rng.choice(["Nobody  records it", "m" * 600]))
        given |= _some(rng, 0.15, time=_time(rng, columns or ["x"]))
        given |= _some(rng, 0.15, concept=_some(rng, 0.6, name=rng.choice(NAMES), description=_text(rng, 3),
                                                synonyms=rng.sample([*NAMES, "hoist"], 3)))  # fmt: skip
        if rng.random() < 0.25:
            low = rng.choice([columns, columns, [column.lower() for column in columns]]) or ["x"]
            given["metric"] = _some(
                rng, 0.5, id="given_id", name=rng.choice(NAMES), object=rng.choice([*names, "nothing"]),
                synonyms=["lifting", "𝔘"], unit="u", nullHandling="zero",
            )  # fmt: skip
            given["metric"] |= _some(rng, 0.7, aggregation=rng.choice(
                ["count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count"]))  # fmt: skip
            given["metric"] |= _some(rng, 0.7, column=rng.choice(low))
            given["metric"] |= _some(rng, 0.4, filters=[_filter(rng, low) for _ in range(rng.randrange(3))])
            given["metric"] |= _some(rng, 0.3, numerator="a", denominator="b")
            given["metric"] |= _some(rng, 0.2, transition={
                "entity": rng.choice(low), "state": rng.choice(low), "from": ["0"], "to": ["1"],
                "orderBy": rng.choice(low), **_some(rng, 0.4, tieBreakers=[rng.choice(low)], count="entities",
                                                   duplicates="keep", missingPrevious="count", lookbackDays=0,
                                                   withinSeconds=9),
            })  # fmt: skip
        case: dict[str, Any] = {"connectorId": "c1", "objects": objects, "views": views, "request": asked,
                                "input": given}  # fmt: skip
        if rng.random() < 0.5:
            reply = {
                "calculation": rng.choice(["count", "count_distinct", "sum", "avg", "transition", "none"]),
                "column": rng.choice(["", *columns]), "filterColumn": rng.choice(["", *columns]),
                "filterValues": rng.choice([[], ["1"], ["1", "SMS"]]), "entity": rng.choice(["", *columns]),
                "state": rng.choice(["", *columns]), "from": rng.choice([[], ["0"]]), "to": rng.choice([[], ["1"]]),
                "name": rng.choice(["", "Model  name"]),
            }  # fmt: skip
            if rng.random() < 0.15:
                reply[rng.choice(list(reply))] = rng.choice([5, "x" * 300, ["a"] * 11, None])
            case["reply"] = None if rng.random() < 0.05 else reply
        out.append(case)
    return [*out, *_aimed()]


def _aimed() -> list[dict[str, Any]]:
    """Explanations aimed at what chance seldom lines up."""
    view = "dbo.vw_Aimed"

    def case(text: str, columns: dict[str, tuple[str, list[str]]], kind: str = "unknown_term",
             subject: str = "completed lifts", **asked: Any) -> dict[str, Any]:  # fmt: skip
        obj = {"name": view, "type": "view",
               "columns": [{"name": name, "type": made} for name, (made, _) in columns.items()]}  # fmt: skip
        profiles = [{"column": name, "topValues": [{"value": value, "count": 1} for value in values]}
                    for name, (_, values) in columns.items() if values]  # fmt: skip
        return {
            "connectorId": "c1", "objects": [obj], "views": {view: {"profiles": profiles}},
            "request": {"ambiguityType": kind, "subject": subject, "conceptKey": None, "options": [],
                        "context": asked},
            "input": {"kind": "definition", "text": text},
        }  # fmt: skip

    times = {"EventTime": ("datetime2", [])}
    both = {"Latch": ("int", []), "Words": ("nvarchar", ["zero", "one"]), "State": ("int", ["0", "1"]), **times}
    state = {"LatchID": ("int", []), "State": ("int", ["0", "1"]), **times}
    stated = {**state, "EventTime": ("datetime2", [])}

    def timed(one: dict[str, Any]) -> dict[str, Any]:
        said = {"column": "EventTime", "storedAs": "utc", "timezone": "UTC"}
        return {**one, "input": {**one["input"], "time": said}}

    out = [
        timed(case("It goes from zero to one for each latch", both)),
        timed(case("State goes from 0 to 1 per LatchID within 2 hours, ordered by EventTime", stated)),
        timed(case("State goes from 0 to 1 per LatchID within 3 days", stated)),
        case("count of rows where State = 1 , " + "long " * 300, {"State": ("int", ["1"])}),
        case("hunter2-held = Queued, 1 = Sent", {"State": ("int", ["1"])}, "coded_values", object=view,
             column="State", values=[{"value": "1", "count": 1}]),
        case("State goes from 0 to hunter2-held per LatchID", state),
    ]  # fmt: skip
    for name in ("\U00010428lifts", "\U00010428", "\U0001e922 lift"):  # letters past the first plane that have capitals
        one = case("count of rows where State = 1", {"State": ("int", ["1"])}, subject=name)
        out.append(one)
        out.append({**one, "input": {"kind": "definition", "text": f"a {name} is a row where State = 1",
                                     "concept": {"name": name}}})  # fmt: skip
    return out


def strategies(seed: int, count: int) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    words = [
        "password",
        "token",
        "secret",
        "otp",
        "pin",
        "email",
        "mail",
        "phone",
        "tel",
        "address",
        "street",
        "zip",
        "login",
        "ssn",
        "passport",
        "iban",
        "mrn",
        "nhs",
        "nid",
        "national",
        "card",
        "license",
        "birth",
        "dob",
        "salary",
        "wage",
        "payroll",
        "diagnosis",
        "icd10",
        "complaint",
        "medical",
        "patient",
        "doctor",
        "staff",
        "customer",
        "user",
        "person",
        "owner",
        "manager",
        "name",
        "full",
        "first",
        "last",
        "surname",
        "nickname",
        "initials",
        "clinic",
        "department",
        "city",
        "provider",
        "insurance",
        "status",
        "type",
        "file",
        "table",
        "item",
        "test",
        "drug",
        "invoice",
        "gender",
        "role",
        "count",
        "total",
        "id",
        "key",
        "guid",
        "code",
        "number",
        "no",
        "ref",
        "text",
        "body",
        "note",
        "comment",
        "summary",
        "details",
        "feedback",
        "paid",
        "valid",
        "void",
        "android",
        "rapid",
        "kind",
        "tenant",
        "workspace",
        "names",
        "ids",
        "codes",
        "class",
        "pass",
        "statuses",
        "ss",
    ]
    out = []
    for _ in range(count):
        parts = [rng.choice(words) for _ in range(rng.randrange(1, 4))]
        style = rng.randrange(5)
        name = (
            "_".join(parts) if style == 0 else "".join(part.title() for part in parts) if style == 1
            else "".join(parts) if style == 2 else " ".join(part.upper() for part in parts) if style == 3
            else parts[0] + rng.choice(["ID", "Id", "id", "_ID", "e_mail", "MRN", "ſid", "1"])
        )  # fmt: skip
        out.append({
            "column": {"name": rng.choice([name, name, f"e_mail_{name}", f"email{name}"]), "type": rng.choice(TYPES),
                       **_some(rng, 0.4, maxLength=rng.choice([-1, 0, 100, 101, None]))},
            "classification": rng.choice([None] * 6 + ["internal", "confidential", "restricted"]),
            "objectName": rng.choice([None, "dbo.clinics", "dbo.patients", "dbo.vw_Departments", "users", "x.y.z",
                                      "dbo.vw_ItemType", ""]),
        })  # fmt: skip
    return out


def keys(seed: int, count: int) -> list[str]:
    rng = random.Random(seed)
    alphabet = ["a", "B", "z", "1", "_", " ", "-", ".", "é", "É", "İ", "ß", "Σ", "ſ", "K", "ﬁ", "Ⅻ", "²", "ع", "ٌ", "١",
                "中", "ǅ", "𝔘", "\n", "\u00a0", "the ", "how many ", "lifts", "ies", "ات", "ال", "2026-01-01"]  # fmt: skip
    return [
        *NAMES,
        *PHRASES,
        *("".join(rng.choice(alphabet) for _ in range(rng.randrange(0, 50))) for _ in range(count)),
    ]


def catalogs(seed: int, count: int) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    out = []
    for _ in range(count):
        objects = []
        for name in rng.sample(["dbo.a", "dbo.b", "B", "[dbo].[A]"], rng.randrange(1, 3)):
            columns = [{"name": column, **_some(rng, 0.5, role=rng.choice(["text", "dimension", "time"]))}
                       for column in rng.sample(["Id", "State", "At", "N"], rng.randrange(1, 5))]  # fmt: skip
            objects.append({"name": name, "columns": columns, **_some(rng, 0.5, time={
                "column": rng.choice(["At", "at", "Missing"]), "storedAs": "utc", "timezone": "UTC"})})  # fmt: skip
        column = ["Id", "State", "At", "N", "id", "Missing"]
        metrics = []
        for _metric in range(rng.randrange(5)):
            aggregation = rng.choice(["count", "count_distinct", "sum", "avg", "min", "ratio", "transition_count"])
            metrics.append({
                "id": rng.choice(["m", "n", "o", "p"]), "name": rng.choice(["M", "N"]), "aggregation": aggregation,
                "object": rng.choice(["dbo.a", "a", "dbo.b", "dbo.c"]), **_some(rng, 0.6, column=rng.choice(column)),
                **_some(rng, 0.6, numerator=rng.choice(["m", "n", "q"]), denominator=rng.choice(["m", "o", "p"])),
                **_some(rng, 0.6 if aggregation == "transition_count" else 0.1, transition={
                    "entity": rng.choice(column), "state": rng.choice(column), "orderBy": rng.choice(column),
                    **_some(rng, 0.4, tieBreakers=rng.sample(column, 2))}),
                **_some(rng, 0.3, filters=[{"column": rng.choice(column)}]),
            })  # fmt: skip
        values = [{"id": rng.choice(["v", "w"]), "object": rng.choice(["dbo.a", "dbo.c"]), "column": rng.choice(column),
                   "canonical": "c"} for _ in range(rng.randrange(3))]  # fmt: skip
        out.append({"objects": objects, **_some(rng, 0.9, metrics=metrics), **_some(rng, 0.6, values=values)})
    return out


SNAPSHOT: Final = {"id": "snap", "fingerprint": "f" * 64, "objects": [
    {"name": "dbo.vw_L", "type": "view", "columns": [
        {"name": name, "type": kind} for name, kind in (
            ("EventID", "bigint"), ("LatchID", "int"), ("EventTime", "datetime2"), ("State", "int"),
            ("Site", "nvarchar"), ("PatientName", "nvarchar"), ("TenantId", "int"))]},
    {"name": "dbo.vw_M", "type": "view", "columns": [
        {"name": "MessageID", "type": "bigint"}, {"name": "Status", "type": "int", "nullable": False}]},
]}  # fmt: skip


def definitions(seed: int, count: int) -> list[dict[str, Any]]:
    """Definitions for the registry's schemas and checks: mostly one thing wrong or odd about a sound one."""
    rng = random.Random(seed)
    junk: tuple[Any, ...] = (None, True, 0, -1, 1.5, 2**60, "", " ", "x", "X" * 1001, [], {}, ["x"], ["a"] * 31,
                             [" a ", "a", "a"], {"a": 1}, "dbo.vw_L", "State", "Missing", "PatientName")  # fmt: skip

    def spoil(value: Any, depth: int = 0) -> Any:
        if not isinstance(value, dict) or not value:
            return rng.choice(junk)
        out = dict(value)
        key = rng.choice([*out, "extra", "__proto__", "synonyms", "description", "governed", "time", "column", "grain"])
        if rng.random() < 0.2:
            out.pop(key, None)
        elif isinstance(out.get(key), dict) and rng.random() < 0.7 and depth < 3:
            out[key] = spoil(out[key], depth + 1)
        elif key == "governed":
            out[key] = {"definitionId": rng.choice(["d1", "bad id"]), "version": rng.choice([0, 1, -1, 2**60])}
        else:
            out[key] = rng.choice(junk)
        return out

    def sound() -> tuple[str, dict[str, Any]]:
        key = rng.choice(["lift", "delivered", "site"])
        kind = rng.choice(["concept", "mapping", "metric", "metric", "relationship"])
        if kind == "concept":
            return kind, {
                "key": key,
                "name": rng.choice([" Lift ", "Site"]),
                **_some(rng, 0.5, description=" d ", synonyms=[" a ", "a", "b"], nature="metric"),
            }
        if kind == "mapping":
            role = rng.choice(["measure", "dimension", "time", "code_value", "state"])
            body: dict[str, Any] = {
                "conceptKey": key, "connectorId": "c1", "object": rng.choice(["dbo.vw_L", "VW_L", "dbo.vw_M"]),
                "role": role,
            }  # fmt: skip
            if rng.random() < 0.8:
                body["column"] = rng.choice(["state", "State", "Site", "EventTime", "Status"])
            else:
                body["missing"] = "no source"
            if role == "code_value":
                body["value"] = {"stored": "1", "label": " One ", **_some(rng, 0.7, aliases=["x", "x"])}
            if role == "time" and rng.random() < 0.7:
                body["time"] = {"storedAs": "utc", "timezone": "UTC"}
            return kind, body
        if kind == "metric":
            aggregation = rng.choice(["count", "sum", "transition_count", "ratio"])
            metric: dict[str, Any] = {"id": key, "name": "N", "object": rng.choice(["dbo.vw_L", "vw_l"]),
                                      "aggregation": aggregation,
                                      **_some(rng, 0.4, description="d", synonyms=[" s ", "s"], unit=" u ")}  # fmt: skip
            if aggregation == "sum":
                metric["column"] = rng.choice(["state", "LatchID", "PatientName", "TenantId"])
            if aggregation == "ratio":
                metric |= {"numerator": "a", "denominator": "b"}
            if aggregation == "transition_count":
                metric["transition"] = {
                    "entity": "latchid", "state": rng.choice(["State", "latchID"]), "from": ["0", "0"], "to": ["1"],
                    "orderBy": rng.choice(["EventTime", "EventID"]),
                    **_some(rng, 0.3, tieBreakers=["EventID"], lookbackDays=0),
                }  # fmt: skip
            if rng.random() < 0.3:
                metric["filters"] = [{"column": "site", "op": rng.choice(["eq", "gt", "is_null"]),
                                      **_some(rng, 0.8, values=rng.choice([["A"], ["1"], []]))}]  # fmt: skip
            return kind, {
                "conceptKey": key,
                "connectorId": "c1",
                "metric": metric,
                **_some(rng, 0.6, time={"column": "EventTime", "storedAs": "utc", "timezone": "UTC"}),
            }
        return kind, {
            "connectorId": "c1",
            "from": {"object": "dbo.vw_L", "columns": ["latchid"]},
            "to": {"object": "dbo.vw_M", "columns": rng.choice([["Status"], ["Status", "MessageID"]])},
            "cardinality": "one_to_one",
            **_some(rng, 0.4, description=" d "),
        }

    out = []
    for _ in range(count):
        kind, body = sound()
        for _spoil in range(rng.choice([0, 0, 1, 1, 2])):
            body = spoil(body) if isinstance(body, dict) else body
        out.append({"kind": kind if rng.random() < 0.98 else rng.choice(["concept", "other"]), "body": body})
    return out


def saver(seed: int, count: int) -> list[dict[str, Any]]:
    """Operations on the checkpoint saver, over few threads, namespaces and ids so that they meet."""
    rng = random.Random(seed)
    values: tuple[Any, ...] = (None, True, 0, -1.5, "", "text", "\U0001f600 \u2028", [], [1, [2, "a"]], {},
                               {"waiting": "clarification", "n": None}, {"b": 1, "a": {"10": 1, "2": 2}})  # fmt: skip
    threads, ids = ["ask_1", "onb_2", "ask_3"], [f"1f0{n:02d}" for n in range(8)]

    def config(wanted: float = 0.5) -> dict[str, Any]:
        return {"configurable": {
            **_some(rng, 0.97, thread_id=rng.choice([*threads, *threads, ""])),
            **_some(rng, 0.5, checkpoint_ns=rng.choice(["", "", "sub"])),
            **_some(rng, wanted, checkpoint_id=rng.choice(ids)),
        }}  # fmt: skip

    out: list[dict[str, Any]] = []
    for _ in range(count):
        op = rng.choice(["put"] * 6 + ["putWrites"] * 6 + ["getTuple"] * 4 + ["list"] * 4 + ["compact", "deleteThread"])
        if rng.random() < 0.5 and op in ("compact", "deleteThread"):
            op = "getTuple"
        one: dict[str, Any] = {"op": op}
        if op == "put":
            one |= {"config": config(0.6), "checkpoint": {
                "v": 4, "id": rng.choice(ids), "ts": "2026-01-01T00:00:00.000Z",
                "channel_values": {name: rng.choice(values) for name in rng.sample(["plan", "memory", "route", "10", "2"], 2)},
                "channel_versions": {"plan": rng.randrange(9)}, "versions_seen": {"node": {"plan": 1}},
            }, "metadata": {"source": rng.choice(["input", "loop"]), "step": rng.randrange(-1, 3), "parents": {}}}  # fmt: skip
        elif op == "putWrites":
            channels = ["plan", "memory", "__error__", "__resume__", "__scheduled__"]
            one |= {"config": config(0.9), "task": rng.choice(["t1", "t2"]), "path": rng.choice([None, "", "~a", "~b"]),
                    "writes": [[rng.choice(channels), rng.choice(values)] for _write in range(rng.randrange(1, 4))]}  # fmt: skip
        elif op == "getTuple":
            one |= {"config": config(0.4)}
        elif op == "list":
            options: dict[str, Any] = _some(rng, 0.4, limit=rng.randrange(0, 4))
            options |= _some(rng, 0.4, filter={rng.choice(["source", "step", "none"]): rng.choice(["loop", 0, 1])})
            options |= _some(rng, 0.3, before={"configurable": {"checkpoint_id": rng.choice(ids)}})
            one |= {"config": config(0.15), "options": options}
        else:
            one |= {"thread": rng.choice(threads)}
        out.append(one)
    return out

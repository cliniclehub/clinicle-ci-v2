"""The analytics parity corpus (Slice 5 step b): catalogs, questions and the context each is planned in, sent to
analytics_driver.ts, which runs Node's own engine over them with the `analytics` shadow on.

Catalogs: the clinic catalog of analytics/clinic.testkit.ts as it is, the messaging catalog of analytics.test.ts, the
clinic catalog stored in UTC in Berlin, a latch history with transition counts (semantic.latch.test.ts's rule and its
variants), a catalog of every aggregation, filter operator and odd name, and seeded random catalogs. Questions: every
question analytics.test.ts and analytics.fixes.test.ts plan, then seeded ones built from each catalog's own words
(metric names and synonyms, value aliases, columns), period phrases in English and Arabic, rankings, breakdowns,
follow-ups, typos, Arabic-Indic digits, change requests, words the catalog does not define, the start of a value's
name (for the search index to read), "constructor", and characters that fold under NFKD. Each is planned at a seeded
instant in a seeded zone, by a deterministic, auto or model-only planner, with a scripted model (ollama.ts's own
attempts over a scripted reply, or a model that returns values) and a scripted search index, a previous plan, a hint or
repair feedback, and seeded rows. Then held values in every fold and source the shadow checks, search hits at each
similarity threshold exactly, letters only Node's case tables change, and the days each clock change of zones that
change at midnight or by part of an hour falls on, from catalogs stored in UTC there.
"""

from __future__ import annotations

import random
import re
from pathlib import Path
from typing import Any, Final, cast

from clinicle_app.core import jstime

REPO: Final = Path(__file__).resolve().parents[4]
ANALYTICS: Final = REPO / "be/ai/server/agent-platform/analytics"
Json = Any

CASES: Final = 5_600


def _value(column: str, canonical: str, aliases: list[str], obj: str = "dbo.ci_visits") -> dict[str, Json]:
    key = re.sub(r"[^a-z0-9]+", "_", f"{column}_{canonical}".lower())
    return {"id": re.sub(r"_+$", "", key), "object": obj, "column": column, "canonical": canonical, "aliases": aliases}


def clinic_definition(time: dict[str, str] | None = None) -> dict[str, Json]:
    """clinic.testkit.ts `clinicDefinition`, key for key."""
    return {
        "domain": "Clinics",
        "objects": [
            {
                "name": "dbo.ci_visits",
                "description": "One row per scheduled visit",
                "grain": "one visit",
                "time": time or {"column": "visit_date", "storedAs": "local", "timezone": "Asia/Amman"},
                "columns": [
                    {"name": "visit_id", "description": "", "role": "identifier"},
                    {
                        "name": "visit_date",
                        "description": "Day of the visit",
                        "role": "time",
                        "synonyms": ["date", "التاريخ"],
                    },
                    {
                        "name": "visit_type",
                        "description": "",
                        "role": "dimension",
                        "synonyms": ["visit type", "type of visit", "نوع الزيارة"],
                    },
                    {"name": "status", "description": "", "role": "dimension", "synonyms": ["visit status", "الحالة"]},
                    {
                        "name": "wait_minutes",
                        "description": "",
                        "role": "measure",
                        "synonyms": ["wait", "وقت الانتظار"],
                    },
                    {
                        "name": "clinic",
                        "description": "",
                        "role": "dimension",
                        "synonyms": ["clinics", "العيادة", "عيادة", "العيادات"],
                    },
                    {"name": "clinic_city", "description": "", "role": "dimension", "synonyms": ["city", "المدينة"]},
                    {
                        "name": "department",
                        "description": "",
                        "role": "dimension",
                        "synonyms": ["departments", "القسم", "قسم", "الأقسام"],
                    },
                    {"name": "amount_jod", "description": "", "role": "measure", "synonyms": ["amount", "المبلغ"]},
                    {"name": "paid", "description": "Whether the invoice is paid", "role": "dimension"},
                ],
            }
        ],
        "entities": [],
        "relationships": [],
        "definitions": [],
        "statusMappings": [],
        "templates": [],
        "metrics": [
            {
                "id": "visits",
                "name": "Visits",
                "description": "Every scheduled visit",
                "object": "dbo.ci_visits",
                "aggregation": "count",
                "synonyms": ["visit", "appointments", "عدد الزيارات", "الزيارات", "زيارة", "المواعيد"],
            },
            {
                "id": "no_shows",
                "name": "No-shows",
                "description": "",
                "object": "dbo.ci_visits",
                "aggregation": "count",
                "filters": [{"column": "status", "op": "eq", "values": ["no_show"]}],
                "synonyms": ["no shows", "missed visits", "الغياب"],
            },
            {
                "id": "no_show_rate",
                "name": "No-show rate",
                "description": "",
                "object": "dbo.ci_visits",
                "aggregation": "ratio",
                "numerator": "no_shows",
                "denominator": "visits",
                "synonyms": ["no show rate", "نسبة عدم الحضور", "نسبة الغياب"],
            },
            {
                "id": "revenue",
                "name": "Revenue",
                "description": "",
                "object": "dbo.ci_visits",
                "aggregation": "sum",
                "column": "amount_jod",
                "synonyms": ["income", "الإيرادات"],
            },
            {
                "id": "paid_revenue",
                "name": "Paid revenue",
                "description": "",
                "object": "dbo.ci_visits",
                "aggregation": "sum",
                "column": "amount_jod",
                "filters": [{"column": "paid", "op": "eq", "values": ["true"]}],
                "synonyms": ["collected revenue", "الإيرادات المدفوعة"],
            },
            {
                "id": "average_wait",
                "name": "Average wait",
                "description": "",
                "object": "dbo.ci_visits",
                "aggregation": "avg",
                "column": "wait_minutes",
                "synonyms": ["average wait time", "waiting time", "متوسط وقت الانتظار", "متوسط الانتظار"],
            },
        ],
        "values": [
            _value("status", "completed", ["completed", "attended", "المكتملة", "مكتملة"]),
            _value("status", "no_show", ["no show", "no-show", "missed", "عدم الحضور"]),
            _value("status", "cancelled", ["cancelled", "canceled", "الملغاة", "ملغاة"]),
            _value("clinic", "Amman Central Clinic", ["amman central", "عيادة عمان المركزية"]),
            _value("clinic", "Irbid North Clinic", ["irbid", "إربد", "عيادة إربد"]),
            _value("clinic", "Zarqa Family Clinic", ["zarqa", "الزرقاء"]),
            _value("clinic", "Aqaba Coastal Clinic", ["aqaba", "العقبة"]),
            _value("department", "Cardiology", ["cardiology", "القلب"]),
            _value("department", "Pediatrics", ["pediatrics", "الأطفال"]),
            _value("visit_type", "telehealth", ["telehealth", "عن بعد"]),
            _value("paid", "true", ["paid", "مدفوعة"]),
        ],
    }


def ops_definition() -> dict[str, Json]:
    """analytics.test.ts's messaging catalog."""
    return {
        "domain": "Messaging",
        "objects": [
            {
                "name": "ops.vw_Messages",
                "description": "Outbound messages",
                "grain": "one message",
                "time": {"column": "SentAt", "storedAs": "utc", "timezone": "Asia/Amman"},
                "columns": [
                    {"name": "MessageId", "description": "", "role": "identifier"},
                    {
                        "name": "Status",
                        "description": "Delivery state",
                        "role": "dimension",
                        "synonyms": ["delivery status"],
                    },
                    {"name": "Channel", "description": "", "role": "dimension", "synonyms": ["channel"]},
                    {"name": "SentAt", "description": "", "role": "time"},
                    {"name": "Body", "description": "", "role": "text"},
                ],
                "rowFilter": {"column": "TenantId", "source": "workspace"},
            },
            {
                "name": "ops.vw_Users",
                "description": "Users",
                "columns": [
                    {"name": "UserRole", "description": "", "role": "dimension"},
                    {"name": "IsActive", "description": "", "role": "dimension"},
                ],
            },
        ],
        "entities": [],
        "relationships": [],
        "definitions": [],
        "statusMappings": [],
        "templates": [],
        "metrics": [
            {
                "id": "messages",
                "name": "Messages",
                "description": "All messages",
                "object": "ops.vw_Messages",
                "aggregation": "count",
                "synonyms": ["message volume", "messages sent"],
            },
            {
                "id": "delivered_messages",
                "name": "Delivered messages",
                "description": "",
                "object": "ops.vw_Messages",
                "aggregation": "count",
                "filters": [{"column": "Status", "op": "eq", "values": ["Delivered"]}],
            },
            {
                "id": "delivery_rate",
                "name": "Delivery rate",
                "description": "",
                "object": "ops.vw_Messages",
                "aggregation": "ratio",
                "numerator": "delivered_messages",
                "denominator": "messages",
            },
            {
                "id": "users",
                "name": "Users",
                "description": "",
                "object": "ops.vw_Users",
                "aggregation": "count",
                "synonyms": ["accounts"],
            },
        ],
        "values": [
            {
                "id": "status_delivered",
                "object": "ops.vw_Messages",
                "column": "Status",
                "canonical": "Delivered",
                "aliases": ["delivered"],
            },
            {
                "id": "status_failed",
                "object": "ops.vw_Messages",
                "column": "Status",
                "canonical": "Failed",
                "aliases": ["failed", "undelivered"],
            },
            {
                "id": "role_admin",
                "object": "ops.vw_Users",
                "column": "UserRole",
                "canonical": "Admin",
                "aliases": ["administrators", "admins"],
            },
            {
                "id": "active_yes",
                "object": "ops.vw_Users",
                "column": "IsActive",
                "canonical": "1",
                "aliases": ["active"],
            },
        ],
    }


LATCH: Final = "dbo.vw_LatchHistory"


def latch_definition(stored: str, zone: str) -> dict[str, Json]:
    rule = {"entity": "LatchID", "state": "State", "from": ["0"], "to": ["1"], "orderBy": "EventTime", "count": "transitions",
            "duplicates": "collapse", "missingPrevious": "exclude", "lookbackDays": 30}  # fmt: skip
    return {
        "domain": "Latches",
        "objects": [
            {
                "name": LATCH,
                "description": "One reading of one latch",
                "time": {"column": "EventTime", "storedAs": stored, "timezone": zone},
                "columns": [
                    {"name": "EventID", "description": "", "role": "identifier"},
                    {"name": "LatchID", "description": "The latch", "role": "identifier", "synonyms": ["latch"]},
                    {"name": "EventTime", "description": "", "role": "time"},
                    {"name": "State", "description": "", "role": "dimension", "synonyms": ["state"]},
                    {"name": "Site", "description": "", "role": "dimension", "synonyms": ["site", "sites", "الموقع"]},
                ],
            }
        ],
        "entities": [],
        "relationships": [],
        "definitions": [],
        "statusMappings": [],
        "templates": [],
        "metrics": [
            {
                "id": "completed_lifts",
                "name": "Completed lifts",
                "description": "A 0 to 1 transition of a latch",
                "object": LATCH,
                "aggregation": "transition_count",
                "transition": rule,
                "synonyms": ["lifts", "رفعات"],
                "unit": "lifts",
            },
            {
                "id": "latches_lifted",
                "name": "Latches lifted",
                "description": "",
                "object": LATCH,
                "aggregation": "transition_count",
                "transition": {
                    **rule,
                    "count": "entities",
                    "duplicates": "keep",
                    "missingPrevious": "count",
                    "lookbackDays": 7,
                    "tieBreakers": ["EventID"],
                    "withinSeconds": 3600,
                },
            },
            {
                "id": "drops",
                "name": "Drops",
                "description": "",
                "object": LATCH,
                "aggregation": "transition_count",
                "transition": {**rule, "from": ["1", "2"], "to": ["0"], "lookbackDays": 0},
                "synonyms": ["releases"],
            },
            {
                "id": "readings",
                "name": "Readings",
                "description": "",
                "object": LATCH,
                "aggregation": "count",
                "synonyms": ["events"],
            },
        ],
        "values": [
            _value("Site", site, [site.lower(), f"site {site.lower()}"], LATCH) for site in ("A", "B", "Central")
        ],
    }


def kitchen_definition() -> dict[str, Json]:
    """Every aggregation, filter operator, null handling and an odd name, in one catalog."""
    orders = "sales.[Order]]s]"
    return {
        "domain": "Sales",
        "objects": [
            {
                "name": orders,
                "description": "Orders",
                "time": {"column": "PlacedAt", "storedAs": "utc", "timezone": "America/New_York"},
                "columns": [
                    {"name": "OrderId", "description": "", "role": "identifier"},
                    {"name": "PlacedAt", "description": "", "role": "time", "synonyms": ["placed"]},
                    {
                        "name": "Region",
                        "description": "",
                        "role": "dimension",
                        "synonyms": ["regions", "area", "المنطقة"],
                    },
                    {
                        "name": "Product]Line",
                        "description": "",
                        "role": "dimension",
                        "synonyms": ["product line", "line"],
                    },
                    {"name": "Total", "description": "", "role": "measure", "synonyms": ["order total"]},
                    {"name": "Discount", "description": "", "role": "measure"},
                    {"name": "Note", "description": "", "role": "text", "synonyms": ["notes"]},
                    {"name": "CustomerId", "description": "", "role": "identifier", "synonyms": ["customer"]},
                    {"name": "Channel", "description": "", "role": "dimension"},
                ],
            },
            {
                "name": "Stores",
                "description": "Stores, no time column",
                "columns": [
                    {"name": "StoreName", "description": "", "role": "dimension", "synonyms": ["store"]},
                    {"name": "Size", "description": "", "role": "measure"},
                ],
            },
        ],
        "entities": [],
        "relationships": [],
        "definitions": [],
        "statusMappings": [],
        "templates": [],
        "metrics": [
            {
                "id": "orders",
                "name": "Orders",
                "description": "",
                "object": orders,
                "aggregation": "count",
                "synonyms": ["order count", "الطلبات"],
            },
            {
                "id": "customers",
                "name": "Customers",
                "description": "",
                "object": orders,
                "aggregation": "count_distinct",
                "column": "CustomerId",
                "synonyms": ["buyers"],
            },
            {
                "id": "largest_order",
                "name": "Largest order",
                "description": "",
                "object": orders,
                "aggregation": "max",
                "column": "Total",
                "synonyms": ["biggest order"],
            },
            {
                "id": "smallest_order",
                "name": "Smallest order",
                "description": "",
                "object": orders,
                "aggregation": "min",
                "column": "Total",
            },
            {
                "id": "average_discount",
                "name": "Average discount",
                "description": "",
                "object": orders,
                "aggregation": "avg",
                "column": "Discount",
                "nullHandling": "zero",
            },
            {
                "id": "big_sales",
                "name": "Big sales",
                "description": "",
                "object": orders,
                "aggregation": "sum",
                "column": "Total",
                "filters": [
                    {"column": "Total", "op": "gt", "values": ["100"]},
                    {"column": "Region", "op": "neq", "values": ["Test"]},
                ],
            },
            {
                "id": "odd_sales",
                "name": "Odd sales",
                "description": "",
                "object": orders,
                "aggregation": "sum",
                "column": "Total",
                "filters": [
                    {"column": "Total", "op": "lte", "values": ["abc"]},
                    {"column": "Discount", "op": "is_null", "values": []},
                    {"column": "Channel", "op": "in", "values": ["web"]},
                    {"column": "Note", "op": "not_null", "values": []},
                    {"column": "Region", "op": "eq", "values": []},
                ],
            },
            {
                "id": "online_orders",
                "name": "Online orders",
                "description": "",
                "object": orders,
                "aggregation": "count",
                "filters": [{"column": "Channel", "op": "in", "values": ["web", "app"]}],
            },
            {
                "id": "web_share",
                "name": "Web share",
                "description": "",
                "object": orders,
                "aggregation": "ratio",
                "numerator": "web_sales",
                "denominator": "all_sales",
                "synonyms": ["online share"],
            },
            {
                "id": "web_sales",
                "name": "Web sales",
                "description": "",
                "object": orders,
                "aggregation": "sum",
                "column": "Total",
                "filters": [{"column": "Channel", "op": "eq", "values": ["web"]}],
            },
            {
                "id": "all_sales",
                "name": "All sales",
                "description": "",
                "object": orders,
                "aggregation": "sum",
                "column": "Total",
            },
            {
                "id": "buyer_share",
                "name": "Buyer share",
                "description": "",
                "object": orders,
                "aggregation": "ratio",
                "numerator": "web_buyers",
                "denominator": "customers",
            },
            {
                "id": "web_buyers",
                "name": "Web buyers",
                "description": "",
                "object": orders,
                "aggregation": "count_distinct",
                "column": "CustomerId",
                "filters": [{"column": "Channel", "op": "gte", "values": ["2"]}],
            },
            {
                "id": "stores",
                "name": "Stores",
                "description": "",
                "object": "Stores",
                "aggregation": "count",
                "synonyms": ["shops"],
            },
        ],
        "values": [
            _value("Region", "North", ["north", "الشمال"], orders),
            _value("Region", "South", ["south"], orders),
            _value("Region", "Test", ["test region"], orders),
            _value("Channel", "web", ["website", "online"], orders),
            _value("Product]Line", "Garden", ["garden", "gardening"], orders),
            _value("StoreName", "Downtown", ["downtown"], "Stores"),
        ],
    }


_WORDS: Final = [
    "admissions", "beds", "nurses", "shifts", "claims", "denials", "referrals", "labs", "scans", "prescriptions", "refills", "constructor",
    "toString", "valueOf", "ward", "triage", "discharges", "readmissions", "wellness", "vaccines", "studies", "classes", "glass", "bus",
    "المرضى", "الأسرة", "الممرضين", "المطالبات", "التحاليل", "الوصفات", "\U0000ff23\U0000ff4c\U0000ff49\U0000ff4e\U0000ff49\U0000ff43", "ﬁnance", "café", "naïve", "\U0001d400lpha",
    "sum", "max", "min", "average", "total", "count", "number", "top", "most", "least", "each", "per", "by", "year", "month", "week",
]  # fmt: skip
_ZONES: Final = [
    "Asia/Amman",
    "Europe/Berlin",
    "America/New_York",
    "UTC",
    "Asia/Kolkata",
    "Australia/Lord_Howe",
    "Pacific/Chatham",
    "America/Sao_Paulo",
]


def random_definition(rng: random.Random, index: int) -> dict[str, Json]:
    obj = f"gen.T{index}_{rng.choice(_WORDS[:12])}"
    columns: list[dict[str, Json]] = [
        {"name": "Id", "description": "", "role": "identifier"},
        {"name": "At", "description": "", "role": "time"},
    ]
    for at in range(rng.randint(2, 6)):
        word = rng.choice(_WORDS)
        columns.append({"name": f"{word}{at}" if rng.random() < 0.5 else word, "description": "", "role": rng.choice(["dimension", "measure", "text", "dimension"]),
                        **({"synonyms": rng.sample(_WORDS, 2)} if rng.random() < 0.6 else {})})  # fmt: skip
    names = list(dict.fromkeys(column["name"] for column in columns))
    columns = [next(column for column in columns if column["name"] == name) for name in names]
    dims = [column["name"] for column in columns if column["role"] == "dimension"]
    measures = [column["name"] for column in columns if column["role"] == "measure"]
    metrics: list[dict[str, Json]] = [{"id": "rows", "name": rng.choice(_WORDS).capitalize(), "description": "", "object": obj, "aggregation": "count",
                                        "synonyms": rng.sample(_WORDS, rng.randint(0, 3))}]  # fmt: skip
    for at in range(rng.randint(1, 4)):
        aggregation = rng.choice(["count", "sum", "avg", "min", "max", "count_distinct"])
        column = rng.choice(measures or dims or ["Id"])
        metric: dict[str, Json] = {"id": f"m{at}", "name": f"{rng.choice(_WORDS)} {rng.choice(_WORDS)}", "description": rng.choice(["", "a metric"]),
                                   "object": obj, "aggregation": aggregation}  # fmt: skip
        if aggregation != "count":
            metric["column"] = column
        if dims and rng.random() < 0.3:
            metric["filters"] = [
                {"column": rng.choice(dims), "op": rng.choice(["eq", "neq", "in"]), "values": [rng.choice(_WORDS)]}
            ]
        if rng.random() < 0.5:
            metric["synonyms"] = rng.sample(_WORDS, rng.randint(1, 3))
        metrics.append(metric)
    if len(metrics) >= 2 and rng.random() < 0.5:
        metrics.append(
            {
                "id": "share",
                "name": "Share",
                "description": "",
                "object": obj,
                "aggregation": "ratio",
                "numerator": metrics[1]["id"]
                if metrics[1]["aggregation"] in ("count", "sum", "count_distinct")
                else "rows",
                "denominator": "rows",
            }
        )
    values = []
    for at in range(rng.randint(0, 6)):
        if not dims:
            break
        canonical = rng.choice(_WORDS)
        values.append(
            {
                "id": f"v{at}",
                "object": obj,
                "column": rng.choice(dims),
                "canonical": canonical,
                "aliases": rng.sample(_WORDS, rng.randint(0, 2)),
            }
        )
    time = {"column": "At", "storedAs": rng.choice(["utc", "local"]), "timezone": rng.choice(_ZONES)}
    return {"domain": "Generated", "objects": [{"name": obj, "description": "", **({"time": time} if rng.random() < 0.85 else {}), "columns": columns}],
            "entities": [], "relationships": [], "definitions": [], "statusMappings": [], "templates": [], "metrics": metrics, "values": values}  # fmt: skip


def catalogs() -> list[dict[str, Json]]:
    rng = random.Random(5_002)
    built = [
        {"mappingSetId": "ms_clinic", "version": 1, "name": "Clinic visits", "definition": clinic_definition()},
        {"mappingSetId": "ms_ops", "version": 3, "name": "Operations", "definition": ops_definition()},
        {"mappingSetId": "ms_berlin", "version": 2, "name": "Clinic visits (Berlin)",
         "definition": clinic_definition({"column": "visit_date", "storedAs": "utc", "timezone": "Europe/Berlin"})},
        {"mappingSetId": "ms_latch", "version": 4, "name": "Latches", "definition": latch_definition("local", "UTC")},
        {"mappingSetId": "ms_latch_utc", "version": 1, "name": "Latches (Amman)", "definition": latch_definition("utc", "Asia/Amman")},
        {"mappingSetId": "ms_sales", "version": 7, "name": "Sales", "definition": kitchen_definition()},
    ]  # fmt: skip
    for index in range(10):
        built.append(
            {
                "mappingSetId": f"ms_gen{index}",
                "version": index + 1,
                "name": f"Generated {index}",
                "definition": random_definition(rng, index),
            }
        )
    return built


_FIXTURE_CALL: Final = re.compile(
    r"""(?:plan|timeOfQuestion|resolve|parseTime|isChangeRequest|planQuestion\(\{\s*question:)\(?\s*"((?:[^"\\\n]|\\.)*)\""""
)


def fixture_questions() -> list[str]:
    """Every question analytics.test.ts, analytics.fixes.test.ts and value-index.test.ts plan or resolve."""
    found: list[str] = []
    for name in ("analytics.test.ts", "analytics.fixes.test.ts", "value-index.test.ts"):
        text = (ANALYTICS / name).read_text("utf-8")
        for match in _FIXTURE_CALL.finditer(text):
            found.append(match.group(1).replace('\\"', '"').replace("\\\\", "\\"))
    return list(dict.fromkeys(question for question in found if question.strip()))


_LEADS: Final = [
    "",
    "How many",
    "What is the",
    "Show me",
    "Total",
    "كم",
    "ما",
    "اعرض",
    "please",
    "Can you",
    "Give me the",
    "what's",
]
_PERIODS: Final = [
    "", "today", "yesterday", "this week", "last week", "this month", "last month", "last 7 days", "last 30 days", "in the last 3 months",
    "in the past 2 weeks", "last year", "this year", "this quarter", "last quarter", "in October", "in may", "may", "in December 2025",
    "since 2026-11-01", "after 2026-11-01", "until 2026-11-01", "on 2026-11-01", "between 2026-11-01 and 2026-11-05", "between 2024 and 2025",
    "since 2025", "in 2025", "2026", "year to date", "all time", "ever", "fiscal year", "quarter 3", "last ten days", "the last one year",
    "اليوم", "أمس", "هذا الأسبوع", "الأسبوع الماضي", "هذا الشهر", "الشهر الماضي", "هذه السنة", "العام الماضي", "في ٢٠٢٥", "منذ 2026-11-01",
    "بين 2026-11-01 و2026-11-05", "آخر 3 أشهر", "خلال 5 أيام الماضية", "آخر شهرين", "خلال الأسبوعين الماضيين", "منذ بداية السنة", "في شهر مارس",
    "last 999 days", "last 1000 days", "past 12 months", "since 0050-01-01", "between 0050-01-01 and 0060-12-31", "on 9999-12-31", "after 9999-12-31",
    "last week and this month", "today and yesterday", "2026-11-01 2026-11-09 2026-11-03",
]  # fmt: skip
_RANKS: Final = [
    "",
    "top",
    "top 3",
    "highest",
    "lowest 2",
    "most",
    "least",
    "bottom five",
    "top constructor",
    "أعلى",
    "أقل 3",
    "الأكثر",
    "best 101",
    "worst 0",
]
_GROUPS: Final = ["", "by", "per", "each", "for each", "split by", "broken down by", "حسب", "لكل", "في كل", "موزعة حسب", "daily", "weekly", "monthly", "per month",
                  "by day", "حسب الشهر", "يومياً"]  # fmt: skip
_NOISE: Final = ["", "", "", "please", "banana", "for the board", "?", "!", "...", "kids", "admin", "heart", "eye", "video call", "مرضى", "constructor", "Üns",
                 "١٢٣", "camelCaseWord", "x" * 40, "\U0001f600", "ﬁnal"]  # fmt: skip
_CHANGES: Final = ["delete all visits", "Please remove the no-shows", "update me on visits this week", "drop in visits last month?", "can you truncate revenue",
                   "احذف الزيارات", "هل يمكنك تعديل الإيرادات", "حدثني عن الزيارات", "clear", "Wipe everything"]  # fmt: skip


def _phrases(catalog: dict[str, Json]) -> tuple[list[str], list[str], list[str]]:
    definition = catalog["definition"]
    metrics = [
        phrase
        for metric in definition.get("metrics") or []
        for phrase in [metric["name"], *(metric.get("synonyms") or [])]
    ]
    values = [phrase for value in definition.get("values") or [] for phrase in [value["canonical"], *value["aliases"]]]
    columns = [
        phrase
        for obj in definition["objects"]
        for column in obj["columns"]
        for phrase in [column["name"], *(column.get("synonyms") or [])]
    ]
    return metrics, values, columns


def _mutate(rng: random.Random, text: str) -> str:
    roll = rng.random()
    if roll < 0.08 and len(text) > 5:
        at = rng.randrange(1, len(text) - 1)
        return text[:at] + text[at + 1] + text[at] + text[at + 2 :]
    if roll < 0.12:
        return text.upper()
    if roll < 0.15:
        return text.translate(str.maketrans("0123456789", "٠١٢٣٤٥٦٧٨٩"))
    if roll < 0.165:
        # Devanagari and Bengali digits: \p{N} but not JavaScript's ASCII \d, and not folded by normalize.
        return text.translate(
            str.maketrans(
                "0123456789",
                "".join(chr(0x0966 + digit) for digit in range(10))
                if roll < 0.158
                else "".join(chr(0x09E6 + digit) for digit in range(10)),
            )
        )
    if roll < 0.19:
        return text.replace(" ", "  ").replace("a", "a\U00000301", 1)
    return text


def question(rng: random.Random, catalog: dict[str, Json]) -> str:
    metrics, values, columns = _phrases(catalog)
    if rng.random() < 0.04:
        return rng.choice(_CHANGES)
    parts = [rng.choice(_LEADS), rng.choice(_RANKS) if rng.random() < 0.3 else ""]
    if rng.random() < 0.85 and metrics:
        parts.append(rng.choice(metrics))
    if rng.random() < 0.45 and values:
        value = rng.choice(values)
        if rng.random() < 0.15 and len(value) > 5:
            value = value[: rng.randint(4, len(value) - 1)]  # the start of a value's name, for the index to read
        parts.insert(rng.randint(1, len(parts)), value)
    if rng.random() < 0.35:
        group = rng.choice(_GROUPS)
        parts.append(
            f"{group} {rng.choice(columns)}"
            if group not in ("daily", "weekly", "monthly", "per month", "by day", "حسب الشهر", "يومياً")
            else group
        )
    parts.append(rng.choice(_PERIODS) if rng.random() < 0.6 else "")
    if rng.random() < 0.3:
        parts.insert(rng.randint(0, len(parts)), rng.choice(_NOISE))
    text = " ".join(part for part in parts if part)
    return _mutate(rng, text)


def previous_plan(rng: random.Random, catalog: dict[str, Json]) -> dict[str, Json]:
    definition = catalog["definition"]
    metric = rng.choice(definition["metrics"])
    values = [value for value in definition.get("values") or [] if value["object"] == metric["object"]]
    plan: dict[str, Json] = {
        "mappingSetId": catalog["mappingSetId"],
        "metric": metric["id"],
        "filters": [{"valueId": value["id"]} for value in rng.sample(values, min(len(values), rng.randint(0, 2)))],
    }
    if rng.random() < 0.15:
        obj = next(obj for obj in definition["objects"] if obj["name"] == metric["object"])
        plan["filters"].append(
            {"column": rng.choice(obj["columns"])["name"], "values": ["x", "y"][: rng.randint(1, 2)]}
        )
    plan["time"] = rng.choice(
        [{"preset": "all_time"}, {"preset": "last_month"}, {"from": "2026-01-01", "to": "2026-03-31"}]
    )
    roll = rng.random()
    if roll < 0.2:
        obj = next(obj for obj in definition["objects"] if obj["name"] == metric["object"])
        plan["groupBy"] = rng.choice(obj["columns"])["name"]
    elif roll < 0.35:
        plan["series"] = rng.choice(["day", "week", "month"])
    if rng.random() < 0.15:
        plan["order"], plan["limit"] = rng.choice(["asc", "desc"]), rng.randint(1, 5)
    if rng.random() < 0.03:
        plan["filters"] = [{"valueId": value["id"]} for value in values] * 4  # a follow-up may pass the ten-filter cap
    if rng.random() < 0.02:
        plan["note"] = "kept"  # a key the schema does not know
    return plan


_REPLIES: Final = [
    "valid", "valid", "valid", "padded", "clarify", "empty", "dup", "escaped", "extra", "fenced", "prose", "cut", "nothing", "single", "trailing",
    "lines", "control", "badescape", "badunicode", "number", "special", "astral", "colon", "colon2", "deep", "wrong-enum", "missing", "types",
    "long", "lengths", "astral-long", "top-array", "top-null", "bad-values", "astral-garbage",
]  # fmt: skip
_MODEL_NAMES: Final = ["qwen2.5:7b-instruct", "llama3.1:8b", "", "tiny"]
_INDEX_SHAPES: Final = ["spread", "close", "close", "keyword", "edges", "empty", "throw", "suggest-throw", "spread"]
_INDEX_MODELS: Final = [
    "qwen3-embedding:0.6b",
    "qwen3-embedding:0.6b",
    "nomic-embed-text",
    None,
    "constructor:x",
    "__proto__",
    "toString:1",
]
_TIMEZONES: Final = ["Asia/Amman", "Europe/Berlin", "America/New_York", "UTC", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Chatham", "asia/amman",
                     "Pacific/Apia", "America/Sao_Paulo", "Asia/Tehran", "+05:30", "Etc/GMT+12"]  # fmt: skip
# Instants: around now, at month and year ends, on daylight-saving days in Amman, Berlin and New York, on a leap day.
_INSTANTS: Final = [1_795_413_600_000, 1_798_761_599_000, 1_798_761_600_000, 1_774_744_200_000, 1_772_323_200_000, 1_709_164_800_000,
                    1_667_080_800_000, 1_604_188_800_000, 1_935_000_000_000, 33_000_000_000]  # fmt: skip


def case(
    rng: random.Random, catalog_index: int, catalogs_: list[dict[str, Json]], text: str | None = None
) -> dict[str, Json]:
    granted = [catalog_index]
    if rng.random() < 0.2:
        granted.append(rng.randrange(len(catalogs_)))
    granted = list(dict.fromkeys(granted))
    if rng.random() < 0.02:
        granted = []
    catalog = catalogs_[catalog_index]
    mode = rng.choice(["deterministic", "deterministic", "auto", "auto", "ollama"])
    model: dict[str, Json] | None = None
    if mode != "deterministic" or rng.random() < 0.2:
        kind = "value" if rng.random() < 0.15 else "ollama"
        replies = [rng.choice(_REPLIES) for _ in range(rng.randint(1, 4))]
        model = {"kind": kind, "seed": rng.randrange(1 << 30), "replies": replies}
        if rng.random() < 0.8:
            model["model"] = rng.choice(_MODEL_NAMES)
        if rng.random() < 0.05:
            model["contextTokens"] = 2_048
    index = None
    if rng.random() < 0.55:
        index = {"seed": rng.randrange(1 << 30), "vectors": rng.choice(["used", "used", "off", "unavailable"]), "model": rng.choice(_INDEX_MODELS),
                 "shape": rng.choice(_INDEX_SHAPES)}  # fmt: skip
    built: dict[str, Json] = {
        "catalogs": granted, "question": text if text is not None else question(rng, catalog),
        "previous": previous_plan(rng, catalog) if rng.random() < 0.25 else None,
        "now": rng.choice(_INSTANTS) if rng.random() < 0.3 else rng.randint(1_609_459_200_000, 1_924_992_000_000),
        "mode": mode, "model": model, "index": index, "maxRows": rng.choice([200, 200, 50, 7, 1000, 12]),
        "rows": {"seed": rng.randrange(1 << 30), "kind": rng.choice(["normal", "normal", "empty", "nulls", "weird", "ties", "many"])},
    }  # fmt: skip
    if rng.random() < 0.85:
        built["timezone"] = rng.choice(_TIMEZONES)
    if rng.random() < 0.08:
        metric = rng.choice(catalog["definition"]["metrics"])
        built["hint"] = {
            "mappingSetId": catalog["mappingSetId"],
            "metricId": metric["id"],
            "source": rng.choice(["example", "retrieval"]),
        }
    if rng.random() < 0.06:
        built["feedback"] = rng.sample(["metric: Invalid", "The plan names a catalog this person and bot are not granted.", "x" * 400, "Group by a column or show a series, not both.",
                                        "a", "b", "c", "d", "e", "f"], rng.randint(1, 6))  # fmt: skip
    return built


# A question holding a held value only once folded as the port folds it: each fold, and each step of normalize that
# can make one.
FOLDED: Final = [
    ("How many visits for PASSWORD-blue today?", "password"),
    ("visits by clinic for secretCode", "secret code"),
    ("visits by clinic for zxqSecret", "zxq Secret"),
    ("How many visits at Amman Central Clinic last month", "amman central clinic"),
    ("visits in the studies wing", "study"),
    ("visits for Zx\u0664\u0663\u0662\u0661", "Zx4321"),
    ("visits for Zx\u06f4\u06f3\u06f2\u06f1", "Zx4321"),
    ("visits for \uff5a\uff58\uff19\uff11", "zx91"),
    ("visits for zx\u00e991", "zxe91"),
    ("visits for \u0632\u0640\u0628\u0648\u0646", "\u0632\u0628\u0648\u0646"),
    ("visits for \u0671Zx", "\u0627zx"),
    ("visits for Zx\u0649", "zx\u064a"),
    ("visits for \u0632\u0628\u0648\u0646\u0629", "\u0632\u0628\u0648\u0646\u0647"),
    ("visits for Zx\u06a9", "zx\u0643"),
    ("visits for \u0632\u0628\u0648\u06465", "\u0632\u0628\u0648\u0646 5"),
    ("visits for 5\u0632\u0628\u0648\u0646", "5 \u0632\u0628\u0648\u0646"),
    ("visits for zx,91", "zx 91"),
    ("visits \u0644\u0644\u0632\u0628\u0648\u0646", "\u0627\u0644\u0632\u0628\u0648\u0646"),
    ("Zx91", "dbo.zx91"),
    ("visits for Zx_91", "Zx 91"),
    ("visits for Zx.9_1", "Zx.9 1"),
]


def held_cases(catalogs_: list[dict[str, Json]]) -> list[dict[str, Json]]:
    """Inputs holding a held value Node shows only folded, or never prints: in a question, a model's reply (taken or
    refused, written with an escape), repair feedback, or a row entry past the ten an answer lists (a count, a rate
    with no denominator, an empty label, in English and Arabic). The shadow skips them, and never shows the value."""
    base = {"catalogs": [0], "previous": None, "now": 1_795_413_600_000, "mode": "deterministic", "model": None, "index": None, "maxRows": 200,
            "rows": {"seed": 1, "kind": "normal"}, "timezone": "Asia/Amman"}  # fmt: skip
    cases: list[dict[str, Json]] = [
        {**base, "question": question, "held": [held], "heldIn": "question"} for question, held in FOLDED
    ]
    model = {"kind": "ollama", "seed": 7, "model": "qwen2.5:7b-instruct"}
    rows = {**base, "heldIn": "rows"}
    cases.extend(
        [
            {**base, "question": "frobnicate the gizmos", "mode": "ollama", "model": {**model, "replies": ["held-note"]},
             "held": ["password"], "heldIn": "reply"},
            {**base, "question": "frobnicate the gizmos", "mode": "ollama", "model": {**model, "replies": ["held-refused"]},
             "held": ["password"], "heldIn": "reply"},
            {**base, "question": "How many visits", "feedback": ["Use the PASSWORD column"], "held": ["password"], "heldIn": "feedback"},
            {**rows, "question": "How many visits by clinic", "held": ["Clinic 11 11"], "rows": {"seed": 3, "kind": "held"}},
            {**rows, "question": "no-show rate by clinic", "held": ["Zx11 no"], "rows": {"seed": 3, "kind": "held-norate"}},
            {**rows, "question": "\u0646\u0633\u0628\u0629 \u0627\u0644\u063a\u064a\u0627\u0628 \u062d\u0633\u0628 \u0627\u0644\u0639\u064a\u0627\u062f\u0629",
             "held": ["Zx11 \u0644\u0627"], "rows": {"seed": 3, "kind": "held-norate"}},
            {**rows, "question": "visits by clinic", "held": ["(none) 11"], "rows": {"seed": 3, "kind": "held-none"}},
            {**rows, "question": "\u0627\u0644\u0632\u064a\u0627\u0631\u0627\u062a \u062d\u0633\u0628 \u0627\u0644\u0639\u064a\u0627\u062f\u0629",
             "held": ["(\u0641\u0627\u0631\u063a) 11"], "rows": {"seed": 3, "kind": "held-none"}},
        ]
    )  # fmt: skip
    return cases


# Zones whose clocks change at or near local midnight, or by half an hour or 45 minutes: a day's local midnight there
# is found only by asking the zone twice.
DST_ZONES: Final = [
    "America/Havana", "America/Santiago", "Asia/Beirut", "Atlantic/Azores", "America/Nuuk", "America/Scoresbysund",
    "Australia/Sydney", "Australia/Lord_Howe", "Pacific/Chatham",
]  # fmt: skip
_MS_PER_DAY: Final = 86_400_000


def dst_catalogs() -> list[dict[str, Json]]:
    """The clinic catalog with its visits stored in UTC, once in each of DST_ZONES."""
    return [
        {
            "mappingSetId": f"ms_dst{index}",
            "version": 1,
            "name": f"Clinic visits ({zone})",
            "definition": clinic_definition({"column": "visit_date", "storedAs": "utc", "timezone": zone}),
        }
        for index, zone in enumerate(DST_ZONES)
    ]


def _noon(year: int, month: int, date: int) -> int:
    """`Date.UTC(year, month, date, 12)`, for days the rules hold."""
    at = jstime.date_utc(year, month, date, 12)
    assert at is not None
    return at


def transition_days(zone: str, first_year: int = 2024, last_year: int = 2027) -> list[str]:
    """The days (YYYY-MM-DD) on which the zone's offset at noon UTC differs from the day before's, by Node's rules."""
    where = jstime.zone(zone)
    start = _noon(first_year, 0, 1)
    end = _noon(last_year + 1, 0, 1)
    days: list[str] = []
    before = jstime.offset_at(where, start)
    at = start + _MS_PER_DAY
    while at < end:
        offset = jstime.offset_at(where, at)
        if offset != before:
            fields = jstime.local_fields(jstime.zone("UTC"), at)
            days.append(f"{fields.year:04d}-{fields.month + 1:02d}-{fields.date:02d}")
        before = offset
        at += _MS_PER_DAY
    return days


def _shift(day: str, days: int) -> str:
    year, month, date = (int(part) for part in day.split("-"))
    fields = jstime.local_fields(jstime.zone("UTC"), _noon(year, month - 1, date + days))
    return f"{fields.year:04d}-{fields.month + 1:02d}-{fields.date:02d}"


def transition_cases(first_catalog: int) -> list[dict[str, Json]]:
    """Visits on and around each clock change of DST_ZONES, from catalogs stored in UTC there: the window's bounds are
    local midnights on days where one is skipped, repeated or moved by part of an hour."""
    cases: list[dict[str, Json]] = []
    for offset, zone in enumerate(DST_ZONES):
        for day in transition_days(zone):
            year, month, date = (int(part) for part in day.split("-"))
            base = {"catalogs": [first_catalog + offset], "previous": None, "mode": "deterministic", "model": None, "index": None,
                    "maxRows": 200, "rows": {"seed": year * 400 + month * 31 + date, "kind": "normal"}, "timezone": zone}  # fmt: skip
            noon = _noon(year, month - 1, date)
            cases.extend(
                [
                    {**base, "question": f"visits on {day}", "now": 1_795_413_600_000},
                    {
                        **base,
                        "question": f"visits between {_shift(day, -1)} and {_shift(day, 1)}",
                        "now": 1_795_413_600_000,
                    },
                    {
                        **base,
                        "question": f"visits by day between {_shift(day, -2)} and {day}",
                        "now": 1_795_413_600_000,
                    },
                    {**base, "question": "visits today", "now": noon},
                    {**base, "question": "visits yesterday", "now": noon + _MS_PER_DAY},
                ]
            )
    return cases


def tie_cases(catalogs_: list[dict[str, Json]], count: int) -> list[dict[str, Json]]:
    """Questions naming a value by the start of its name, whose search hits meet each similarity threshold exactly: the
    closest a hit may sit below the best one, the confidence and the suggestion levels."""
    rng = random.Random(5_011)
    cases: list[dict[str, Json]] = []
    while len(cases) < count:
        built = read_cases(rng, catalogs_, 1)[0]
        built["index"] = {"seed": rng.randrange(1 << 30), "vectors": "used", "shape": "ties",
                          "model": rng.choice(["qwen3-embedding:0.6b", "qwen3-embedding:0.6b", "other"])}  # fmt: skip
        cases.append(built)
    return cases


# Letters encoded after Unicode 15.1 (Python 3.13's tables) that Node's ICU changes the case of.
_NEW_CASED: Final = ["\U0000a7cbam", "Clinic \U00010d50\U00010d51", "\U0000a7dcx", "\U00010d55ab \U0000a7cb"]


def case_mapping_cases(catalogs_: list[dict[str, Json]]) -> list[dict[str, Json]]:
    """Questions holding letters only Node's case tables lower-case, so the port folds them only with Node's tables."""
    rng = random.Random(5_013)
    cases: list[dict[str, Json]] = []
    for word in _NEW_CASED:
        for text in (f"How many visits {word}", f"visits by clinic {word} last month", f"{word} revenue",
                     f"visits {word} in Cardiology"):  # fmt: skip
            cases.append(case(rng, 0, catalogs_, text))
    return cases


_FOLLOW_UPS: Final = ["and last month?", "what about Irbid", "by department", "and yesterday", "only telehealth", "per week", "top 3 clinics",
                      "and in Cardiology?", "same for Zarqa", "وماذا عن الشهر الماضي", "حسب القسم", "and for cancelled ones", "fiscal year", "until 2026-11-01",
                      "between 2026-11-01 and 2026-11-05 and last week", "by clinic", "lowest", "daily", "and the North region?", "by Region", "site b"]  # fmt: skip


def read_cases(rng: random.Random, catalogs_: list[dict[str, Json]], count: int) -> list[dict[str, Json]]:
    """Questions naming a value by the start of its name, which only the search index can read: read as the value,
    offered as a choice, or left as it was, at the profile's thresholds and around them."""
    cases: list[dict[str, Json]] = []
    while len(cases) < count:
        catalog_index = rng.choice([0, 1, 5, 3])
        catalog = catalogs_[catalog_index]
        values = catalog["definition"].get("values") or []
        if not values:
            continue
        value = rng.choice(values)
        words = [word for word in re.split(r"[^\w]+", value["canonical"]) if len(word) >= 5]
        if not words:
            continue
        word = rng.choice(words).lower()
        prefix = word[: rng.randint(4, len(word) - 1)]
        metric = rng.choice(catalog["definition"]["metrics"])
        built = case(
            rng,
            catalog_index,
            catalogs_,
            f"{rng.choice(['How many', 'Show', ''])} {metric['name']} {prefix} {rng.choice(_PERIODS[:8])}".strip(),
        )
        built["catalogs"] = [catalog_index]
        built["index"] = {"seed": rng.randrange(1 << 30), "vectors": "used", "model": rng.choice(["qwen3-embedding:0.6b", "qwen3-embedding:4b", "other"]),
                          "shape": rng.choice(["clear", "clear", "close", "edges"])}  # fmt: skip
        cases.append(built)
    return cases


def masked_cases(rng: random.Random, catalogs_: list[dict[str, Json]], count: int) -> list[dict[str, Json]]:
    """Questions as Node plans them once a held value was masked out of them: the mask stays in its phrase (alone, it
    is none), and a word beside it is never read as a spelling of a value."""
    mask = "\u2022" * 6
    cases: list[dict[str, Json]] = []
    for at, built in enumerate(read_cases(rng, catalogs_, count)):
        head, _, last = cast(str, built["question"]).rpartition(" ")
        forms = (f"{head} {mask} {last}", f"{head} {last} {mask}", f"{head} {mask}", f"{mask} {head} {mask}{last}")
        cases.append({**built, "question": forms[at % len(forms)]})
    return cases


def follow_up_cases(rng: random.Random, catalogs_: list[dict[str, Json]], count: int) -> list[dict[str, Json]]:
    cases: list[dict[str, Json]] = []
    while len(cases) < count:
        catalog_index = rng.choice([0, 0, 1, 3, 5])
        built = case(rng, catalog_index, catalogs_, _mutate(rng, rng.choice(_FOLLOW_UPS)))
        built["catalogs"] = [catalog_index]
        built["previous"] = previous_plan(rng, catalogs_[catalog_index])
        cases.append(built)
    return cases


def request() -> dict[str, Json]:
    rng = random.Random(55_005)
    catalogs_ = catalogs()
    cases = [case(rng, rng.choice([0, 0, 1, 2]), catalogs_, text) for text in fixture_questions() for _ in range(2)]
    cases.extend(read_cases(rng, catalogs_, 450))
    cases.extend(follow_up_cases(rng, catalogs_, 300))
    while len(cases) < CASES:
        cases.append(case(rng, rng.choice([0, 0, 0, 1, 2, 3, 4, 5, 5, *range(6, len(catalogs_))]), catalogs_))
    cases.extend(held_cases(catalogs_))
    cases.extend(tie_cases(catalogs_, 300))
    cases.extend(case_mapping_cases(catalogs_))
    first = len(catalogs_)
    catalogs_.extend(dst_catalogs())
    cases.extend(transition_cases(first))
    cases.extend(masked_cases(random.Random(55_006), catalogs_[:first], 120))
    return {"catalogs": catalogs_, "cases": cases, "functions": functions(rng)}


def functions(rng: random.Random) -> dict[str, Json]:
    """Inputs for the function-level checks: JSON.parse's messages, the two number formats, the reply schema."""
    pieces = ['{', '}', '[', ']', '"', ':', ',', ' ', '\n', '\r\n', '\t', '1', '0', '-', '.', 'e', '+', 'true', 'false', 'null', 'tru', 'n', 'x',
              '\\', '\\u', '\\u00e9', '\\n', '\x01', 'é', '\U0001f600', '\U00002028', 'NaN', 'undefined', '"a"', '"metric"', '{"a":1}', '[1,2]', '01', '1e5']  # fmt: skip
    texts = ["", " ", "{", "[", "x", "abc", "nul", "[1,]", '{"a" 1}', "{'a':1}", "1 2", '"abc', '"\\x"', '"\\u12"', "-", "1e", "1.", "undefined", "NaN",
             "Infinity", "[object Object]", '{"metric":"0/a",}', "[1 2]", "tru", "  \n {\"a\": \n x}", "a" * 82, '{"a":1}x', "01", '{"a":1', "\U00002028",
             '{"a":1,"b" 2}', '{"a":1,"b"x}', '{"a":1,"b"}', '{"a":1,"b"', "\r\n\r\n x", "\r\r\n\n x", "-0x", "0-", "[" * 3000 + "]" * 3000, "a" * 20, "a" * 21, "a" * 22,
             "\U0001f600" * 12, "x" + "\U0001f600" * 12, "{" * 5 + "}" * 4, '"\\', '"\\\U000020ac"', '"\\\U0001f600"', '"\\u12', '"\\u\U000020ac"',
             '"abc\\\U000000e9"', '{"a":"\\', "[" + "\U0001f600" * 30, '"\\u00"', "[1,,]", '{"a":}', '{,}', '{"a" :1 , }']  # fmt: skip
    for _ in range(4_000):
        texts.append("".join(rng.choice(pieces) for _ in range(rng.randint(1, 16))))
    numbers = [1.005, 1.015, 2.675, 0.125, -0.0, -0.001, 1e21, 1.2345678901234567e19, 123456.785, 0.0005, 1e-7, 5e-324, 1.7976931348623157e308, 0.995,
               9.995, 1234.5, -1234.565, 0.0115, 0.00145, 0.285, 0.2855, 0.99995, 1 / 3, 2 / 3, 0.00049999, 0.12345, 0.0, 7, 100, 999.995, 0.045, 0.055]  # fmt: skip
    for _ in range(3_000):
        numbers.append(rng.choice([rng.random() * 10 ** rng.randint(-6, 12), round(rng.random() * 1000, rng.randint(0, 4)), rng.randint(-10**6, 10**6) / 8,
                                   -rng.random(), rng.randint(0, 10**9) / 1000]))  # fmt: skip
    ids = [(["0/visits", "0/no_shows", "1/visits"], ["0/status_completed"], ["0/clinic", "1", "10", "2"]), ([], [], []),
           (["0/a", "0/a", "0/b"], ["0/x", "0/y"], ["0/c"])]  # fmt: skip
    values: list[Json] = [None, [], 5, "x", {"metric": 5}, {"metric": "0/visits", "valueIds": ["q", 3], "extra": 1, "from": "12345678901", "to": None, "rank": "x"},
                          {"metric": "0/visits", "valueIds": ["0/status_completed"] * 11, "timePreset": "none", "from": "", "to": "", "groupBy": "", "series": "none",
                           "clarification": "x" * 301}, {"from": list(range(11)), "to": {"length": 50}, "clarification": {"length": "9"}, "valueIds": "x" * 12},
                          {"metric": "", "valueIds": [], "timePreset": "today", "from": "", "to": "", "groupBy": "", "series": "none", "clarification": "", "rank": "none"}]  # fmt: skip
    replies = [{"ids": list(ids[at % len(ids)]), "value": value} for at, value in enumerate(values * 3)]
    return {"json": texts, "numbers": numbers, "replies": replies}

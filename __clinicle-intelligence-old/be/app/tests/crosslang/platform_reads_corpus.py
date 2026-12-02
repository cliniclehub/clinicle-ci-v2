"""Seeded platform states for test_platform_reads_parity.py: rows written straight into the database the Node server
made (its own schema), with the odd values the port must answer as Node does or hand back. Synthetic values only."""

from __future__ import annotations

import base64
import hashlib
import json
import random
import sqlite3
from pathlib import Path
from typing import Any, Final

NAMES: Final = (
    "a_x", "a-x", "a0", "A1", "ab", "Ab", "a", "abx", "a bx", "\u00c4rzte", "\u00e4rzte", "Arzte", "Zo\u00eb", "zoe", "\u00c5ngstr\u00f6m", "\u00df",
    "ss", "SS", "\u0130stanbul", "\ufb01le desk", "e\u0301clair", "\u00e9clair", "Eclair", "\u0639\u064a\u0627\u062f\u0629", "\u65e5\u672c\u8a9e", "\U0001f600 bot", "10", "2", "-1",
    "Front desk", "front desk", "billing ", "\u03a9", "\u03c9", "\u01c5", "\ua7dc", "\U00010d50", 'quote "x"', "back\\slash",
    "line\nbreak", "tab\there", "\u2028sep", "\ufeffbom", "",
)  # fmt: skip
EMAILS: Final = (
    "alice@clinic.test", "bob@clinic.test", "carol@clinic.test", "dana@clinic.test", "a_x@clinic.test",
    "a-x@clinic.test", "owner@clinic.test", "boss@clinic.test",
)  # fmt: skip
# `action_receipts.result_json`: why an action failed, with the part it was refused in for a held secret, and what is
# not such a part (actions.ts `refusedFor`).
RESULTS: Final = (
    None, '{"error":"e"}', '{"error":"e","heldField":"title"}', '{"heldField":"data","error":"e"}',
    '{"error":"e","heldField":"id"}', '{"error":"e","heldField":"nothing"}', '{"error":"e","heldField":["title"]}',
    '{"error":"e","heldField":"request"}',
    '{"error":{"heldField":"title"}}',
)  # fmt: skip
BOT_IDS: Final = ("a_x", "a-x", "a0", "A1", "ab", "10", "2", "bot_1", "bot_2", "Bot-3", "z", "constructor", "x" * 40)
OBJECTS: Final = (
    "dbo.vw_Daily", "[dbo].[vw_Daily]", "vw_Daily", "DBO.VW_DAILY", "sales.Orders", "Orders", "[\u00c4rzte].[Termine]",
    "dbo.\u0130ndex", "dbo.Stra\u00dfe", "dbo.\U0001f600",
)  # fmt: skip
COLUMNS: Final = ("Day", "day", "Ward", "\u00c4rzte", "\u0130d", "ID", "amount", "Stra\u00dfe", "a_x", "a-x")
SLUGS: Final = ("a_x", "a-x", "a0", "a1", "ab", "abx", "a--x", "a__x", "z", "0", "10", "2", "sql", "sql-2")
NOW: Final = 1_790_000_000_000
OTHER_WORKSPACE: Final = "ws_other"


class State:
    """One database's rows and the world its server holds beside it."""

    def __init__(self, seed: int, data_dir: Path, defaults: dict[str, Any]) -> None:
        self.rng = random.Random(seed)
        self.seed = seed
        self.data_dir = data_dir
        self.defaults = defaults
        self.clinic = self.rng.random() < 0.35
        self.ids: dict[str, list[str]] = {}
        self.world: dict[str, Any] = {}

    def pick(self, items: Any) -> Any:
        return self.rng.choice(list(items))

    def some(self, items: Any, most: int = 4) -> list[Any]:
        pool = list(items)
        return self.rng.sample(pool, self.rng.randint(0, min(most, len(pool))))

    @staticmethod
    def _told(number: int, value: Any) -> Any:
        """Every third memory record was told to another agent too: neither side shows `alsoBy`."""
        return {"kept": value, "alsoBy": [{"botId": "a1", "writtenFor": "owner"}]} if number % 3 == 0 else value

    def json(self, value: object) -> str:
        """The column's JSON text, sometimes with its non-ASCII text escaped, as JSON.parse reads either."""
        text = json.dumps(value, separators=(",", ":"), ensure_ascii=self.rng.random() < 0.2)
        try:
            text.encode("utf-8")
        except UnicodeEncodeError:  # a lone surrogate is written as its escape
            return json.dumps(value, separators=(",", ":"))
        return text

    def value(self, depth: int = 0) -> Any:
        """Any JSON value a free-form column may hold: keys such as integers, floats, large numbers."""
        choices: list[Any] = [
            None, True, False, 0, 1, -5, 1.5, 5.0, -0.0, 1e21, 1e-7, 123456789012345, self.pick(NAMES), "\ud800 lone",
        ]  # fmt: skip
        if depth < 2 and self.rng.random() < 0.4:
            keys = self.some(("b", "a", "10", "2", "01", "constructor", "__proto__", "\u00e9", "\U0001f600", ""), 5)
            if self.rng.random() < 0.5:
                return {key: self.value(depth + 1) for key in keys}
            return [self.value(depth + 1) for _ in keys]
        return self.pick(choices)

    def time(self) -> int:
        # Few distinct times, so ORDER BY meets ties.
        return NOW + self.rng.randint(0, 6)

    def principal(self, ws: str, who: str | None, admin: bool) -> dict[str, Any]:
        if who is None:
            return {"workspaceId": ws, "kind": "owner", "id": "owner", "email": None, "admin": True}
        if who.startswith("p_"):
            return {"workspaceId": ws, "kind": "person", "id": who, "email": f"{who[2:]}@clinic.test", "admin": admin}
        return {"workspaceId": ws, "kind": "person", "id": person_key(who), "email": who, "admin": admin}

    def audience(self, teams: list[str]) -> dict[str, Any]:
        return {
            "everyone": self.rng.random() < 0.3,
            "teams": self.some([*teams, "team_gone"], 3),
            "people": self.some([*EMAILS, "owner"], 3),
        }

    # ---- the stored shapes ----

    def config(self, teams: list[str]) -> dict[str, Any]:
        kind = self.pick(tuple(self.defaults))
        config = json.loads(json.dumps(self.defaults[kind]))
        capabilities = config["capabilities"]
        for entry in capabilities.values():
            if self.rng.random() < 0.35:
                entry["enabled"] = not entry["enabled"]
        sets = self.some([*self.ids["sets"], "ms_gone"], 4)
        capabilities["sqlKnowledge"]["mappingSetIds"] = self.some(sets, 3)
        execution = capabilities["sqlExecution"]
        execution["mappingSetIds"] = sets
        execution["connectorId"] = self.pick([*self.ids["connectors"], None, "sc_gone"])
        execution["allowedObjects"] = self.some(OBJECTS, 5)
        capabilities["rag"]["knowledgeSpaceIds"] = self.some([*self.ids["spaces"], "ks_gone"], 3)
        capabilities["taskExecution"]["toolIds"] = self.some([*self.ids["tools"], "tool_gone"], 3)
        capabilities["longTermMemory"]["scopes"] = self.some(("user", "team", "organization"), 3)
        capabilities["longTermMemory"]["collections"] = self.some(("Rota", "ward 3", "\u00c4rzte", "_-"), 3)
        capabilities["episodicMemory"]["scope"] = self.pick(("own", "team"))
        capabilities["workflowContext"]["history"] = self.pick(("own", "team"))
        delegation = capabilities["delegation"]
        delegation["agentIds"] = self.some([*BOT_IDS, "gone"], 5)
        scope = self.pick(("listed", "accessible", "accessible", None))
        if scope is None:
            delegation.pop("scope", None)
        else:
            delegation["scope"] = scope
        config["orchestratorId"] = self.pick((None, "a0", "z"))
        config["access"] = self.audience(teams)
        if self.rng.random() < 0.15:  # keys out of order and defaults the schema fills: this port rebuilds them
            config = {key: config[key] for key in reversed(list(config))}
        return config

    def definition(self) -> dict[str, Any]:
        objects = []
        for name in self.some(OBJECTS, 3) or ["dbo.vw_Daily"]:
            columns = []
            for column in self.some(COLUMNS, 5) or ["Day"]:
                entry: dict[str, Any] = {"name": column, "description": self.pick(("", "d", "\u0648\u0635\u0641"))}
                if self.rng.random() < 0.3:
                    entry["type"] = self.pick(("date", ""))
                if self.rng.random() < 0.3:
                    entry["role"] = self.pick(("time", "measure"))
                if self.rng.random() < 0.3:
                    entry["classification"] = self.pick(("internal", "restricted"))
                entry["synonyms"] = self.some(("unit", "ward", "\u0642\u0633\u0645"), 2)
                if self.rng.random() < 0.2:
                    entry.pop("description")
                    entry.pop("synonyms")
                columns.append(entry)
            found: dict[str, Any] = {"name": name, "description": "", "columns": columns}
            if self.rng.random() < 0.3:
                found["rowFilter"] = {"column": "Ward", "source": "person_email"}
            if self.rng.random() < 0.3:
                found["time"] = {"column": "Day", "storedAs": "utc", "timezone": self.pick(("UTC", "Asia/Amman"))}
            if self.rng.random() < 0.2:
                found["grain"] = "one row"
            objects.append(found)
        definition: dict[str, Any] = {
            "domain": self.pick(("", "Clinic")), "objects": objects, "entities": [], "relationships": [],
            "definitions": [{"term": "bed", "meaning": "a bed"}] if self.rng.random() < 0.3 else [],
            "statusMappings": [{"object": "dbo.vw_Daily", "column": "Ward",
                                "values": {"b": "x", "10": "ten", "2": "two", "\u00e9": ""}}]
            if self.rng.random() < 0.4 else [],
            "templates": [{"id": "t1", "title": "T", "sql": "SELECT 1", "parameters": ["p_1"]}]
            if self.rng.random() < 0.3 else [],
        }  # fmt: skip
        if self.rng.random() < 0.5:
            metric: dict[str, Any] = {
                "id": "m_1", "name": "Lifts", "description": "", "object": "dbo.vw_Daily", "aggregation": "count",
            }  # fmt: skip
            if self.rng.random() < 0.5:
                metric["filters"] = [{"column": "Ward", "op": "gte", "values": ["-1.5"]},
                                     {"column": "Ward", "op": "is_null"}]  # fmt: skip
                metric["synonyms"] = ["lift"]
            if self.rng.random() < 0.4:
                metric["transition"] = {"entity": "Id", "state": "State", "from": ["0"], "to": ["1"], "orderBy": "Day"}
                metric["governed"] = {"definitionId": "def_1", "version": 2}
            definition["metrics"] = [metric]
        if self.rng.random() < 0.3:
            definition["values"] = [
                {"id": "v_1", "object": "dbo.vw_Daily", "column": "Ward", "canonical": "ICU", "aliases": []}
            ]
        for key in ("domain", "entities", "relationships", "definitions", "statusMappings", "templates"):
            if self.rng.random() < 0.1:
                del definition[key]
        return definition

    # ---- the rows ----

    def fill(self) -> None:
        db = sqlite3.connect(self.data_dir / "agent-platform.db", isolation_level=None)
        ws = str(db.execute("SELECT value FROM platform_meta WHERE key = 'workspace_id'").fetchone()[0])
        db.execute("PRAGMA foreign_keys = OFF")
        db.execute("BEGIN")
        rng = self.rng

        def insert(table: str, **row: object) -> None:
            if "workspace_id" in row and row["workspace_id"] == ws and rng.random() < 0.08:
                row["workspace_id"] = OTHER_WORKSPACE  # a row of another workspace: never read
            columns = ", ".join(row)
            marks = ", ".join("?" for _ in row)
            query = f"INSERT OR IGNORE INTO {table} ({columns}) VALUES ({marks})"  # noqa: S608
            db.execute(query, tuple(row.values()))

        n = rng.randint
        self.ids["connectors"] = [f"sc_{i}" for i in range(n(0, 7))]
        self.ids["sets"] = [f"ms_{i}" for i in range(n(0, 5))]
        self.ids["spaces"] = [f"ks_{i}" for i in range(n(0, 4))]
        self.ids["tools"] = [f"tool_{i}" for i in range(n(0, 5))]
        teams = [f"team_{i}" for i in range(n(0, 5))]
        secrets: dict[str, str] = {}
        for team in teams:
            insert(
                "access_teams", id=team, workspace_id=ws, name=self.pick(NAMES),
                members_json=self.json(self.some(EMAILS, 4)), created_at=NOW, updated_at=NOW,
                archived_at=NOW if rng.random() < 0.15 else None, description=self.pick(NAMES),
                color=self.pick(("blue", "teal", "mauve", None, "")),
            )  # fmt: skip
        slugs = rng.sample(SLUGS, len(self.ids["connectors"]))
        for connector, slug in zip(self.ids["connectors"], slugs, strict=True):
            ref = self.pick((f"cred_{connector}", f"cred_{connector}", "cred_missing", "", None))
            if ref and ref != "cred_missing" and rng.random() < 0.9:
                secrets[ref] = self.pick(("s3cret", ""))
            insert(
                "sql_connectors", id=connector, workspace_id=ws, name=self.pick(NAMES), host="sql.invalid", port=1433,
                database_name=self.pick(NAMES), username="reader", credential_ref=ref, encrypt=self.pick((0, 1)),
                trust_server_certificate=self.pick((0, 1)), max_rows=n(1, 5000),
                timeout_ms=self.pick((1000, 1500, 2500, 3500, 30000, 120000)), created_by="owner", created_at=NOW,
                updated_at=NOW, disabled_at=NOW if rng.random() < 0.2 else None, slug=slug,
                tier=self.pick(("general", "finance", "restricted", "odd", "")),
            )  # fmt: skip
        for mapping_set in self.ids["sets"]:
            connector = self.pick([*self.ids["connectors"], "sc_gone"])
            for version in range(1, n(2, 4)):
                insert(
                    "sql_mapping_sets", id=mapping_set, version=version, workspace_id=ws, connector_id=connector,
                    name=self.pick(NAMES), status=self.pick(("draft", "approved", "approved", "retired")),
                    definition_json=self.json(self.definition()), schema_hash="h", created_by="owner", created_at=NOW,
                    audience_json=self.json(self.audience(teams)), approved_by=self.pick((None, "owner")),
                    approved_at=self.pick((None, NOW)),
                )  # fmt: skip
                for _ in range(n(0, 3)):
                    insert("sql_mapping_approvals", workspace_id=ws, mapping_set_id=mapping_set, version=version,
                           action=self.pick(("draft", "approve")), actor=self.pick(EMAILS), note=self.pick(NAMES),
                           at=self.time())  # fmt: skip
        for space in self.ids["spaces"]:
            insert(
                "knowledge_spaces", id=space, workspace_id=ws, name=self.pick(NAMES), description=self.pick(NAMES),
                classification=self.pick(("internal", "restricted")),
                sources_json=self.json([
                    {"libraryBotId": bot, "documentIds": self.some(("d1", "d2"), 2)} for bot in self.some(BOT_IDS, 2)
                ]),
                audience_json=self.json(self.audience(teams)), created_by="owner", created_at=NOW, updated_at=NOW,
                archived_at=NOW if rng.random() < 0.2 else None,
            )  # fmt: skip
        for tool in self.ids["tools"]:
            config: dict[str, Any] = {}
            if rng.random() < 0.7:
                config["url"] = self.pick(("https://hooks.example.test/x", ""))
            if rng.random() < 0.7:
                config["secretRef"] = self.pick((f"cred_{tool}", "cred_missing", ""))
                if config["secretRef"].startswith(f"cred_{tool}"):
                    secrets[config["secretRef"]] = "sign"
            insert("task_tools", id=tool, workspace_id=ws, name=self.pick(NAMES), description=self.pick(NAMES),
                   kind=self.pick(("follow_up", "webhook")), config_json=self.json(config), created_by="owner",
                   created_at=NOW, updated_at=NOW, disabled_at=self.pick((None, None, NOW)))  # fmt: skip

        bot_ids: list[str] = rng.sample(list(map(str, BOT_IDS)), n(1, 8))
        bots = [
            {
                "id": bot, "name": self.pick(NAMES), "description": self.pick(NAMES),
                **({"hidden": True} if rng.random() < 0.15 else {}),
                **({"defaultBot": {"person": "x"}} if rng.random() < 0.1 else {}),
            }
            for bot in bot_ids
        ]  # fmt: skip
        self.ids["bots"] = bot_ids
        for bot in [*bot_ids, "gone"]:
            versions = n(0, 4)
            for version in range(1, versions + 1):
                status = self.pick(("draft", "published", "superseded", "archived", "published"))
                issues = self.pick((None, "", self.json([{"level": "warning", "path": "a", "message": "m"}])))
                insert(
                    "bot_config_versions", workspace_id=ws, bot_id=bot, version=version, status=status,
                    config_json=self.json(self.config(teams)), config_hash="c" * 64, validation_json=issues,
                    validated_at=self.pick((None, NOW)), note=self.pick(NAMES), created_by="owner",
                    created_at=self.time(), published_by=self.pick((None, "owner")),
                    published_at=self.pick((None, NOW)),
                )  # fmt: skip
            if versions and rng.random() < 0.85:
                insert("bot_publications", bot_id=bot, workspace_id=ws, version=n(1, versions),
                       state=self.pick(("active", "active", "active", "disabled", "archived")), updated_by="owner",
                       updated_at=NOW)  # fmt: skip

        readers = self.readers()
        people = [None, *EMAILS[:4], *[f"p_{session}" for session in ("s_admin", "s_member", "s_demoted")]]
        snapshots = [f"snap_{i}" for i in range(n(0, 5))]
        self.ids["snapshots"] = snapshots
        for snapshot in snapshots:
            objects = [
                {"name": name, "type": "view", "columns": [{"name": c, "type": "int"} for c in self.some(COLUMNS, 5)]}
                for name in self.some(OBJECTS, 4)
            ]
            insert("schema_snapshots", id=snapshot, workspace_id=ws,
                   connector_id=self.pick([*self.ids["connectors"], "sc_gone", ""]), fingerprint="f",
                   objects_json=self.json(objects), object_count=len(objects), taken_by="owner",
                   taken_at=self.time())  # fmt: skip
            for obj in ("dbo.vw_Daily", "Orders"):
                for column in self.some(COLUMNS, 4):
                    profile: dict[str, Any] = {"column": column, "strategy": "values"}
                    if rng.random() < 0.4:
                        profile["topValues"] = self.pick(([], [{"value": "ICU", "count": 2}], None, 0, ""))
                    if rng.random() < 0.3:
                        profile["min"] = self.pick((None, 0, "2026-01-01"))
                    if rng.random() < 0.3:
                        profile["max"] = self.pick((None, 9.5))
                    if rng.random() < 0.3:
                        profile["note"] = "old note"
                    profile["extra"] = self.value()
                    insert("column_profiles", snapshot_id=snapshot, object_name=obj, column_name=column,
                           workspace_id=ws, strategy="values", profile_json=self.json(profile), sample_method="top",
                           profiled_by="owner", profiled_at=NOW)  # fmt: skip
        for i in range(n(0, 5)):
            insert("catalog_proposals", id=f"prop_{i}", workspace_id=ws, snapshot_id="snap_0", connector_id="sc_0",
                   object_name=self.pick(OBJECTS), status=self.pick(("pending", "accepted", "rejected")),
                   payload_json=self.json({"columns": self.value()}), provenance_json=self.json(self.value()),
                   created_at=self.time(), reviewed_by=self.pick((None, "owner")),
                   mapping_set_id=self.pick((None, "ms_0")))  # fmt: skip
        for i in range(n(0, 6)):
            insert("analytics_queries", id=f"q_{i}", workspace_id=ws, bot_id=self.pick(bot_ids),
                   conversation_key="ui:c", principal_id="owner", question_hash="q",
                   status=self.pick(("answered", "refused", "clarify")), planner="auto", plan_json=None,
                   mapping_set_id=self.pick((None, "ms_0")), semantic_version=self.pick((None, 2)),
                   bot_version=self.pick((None, 1)), sql_hash=None, row_count=self.pick((None, 0, 7)),
                   duration_ms=self.pick((None, 12)), detail=self.pick(NAMES), created_at=self.time(),
                   outcome=self.pick((None, "", "answered")), run_id=self.pick((None, "", "ask_1")),
                   model=self.pick((None, "m")), prompt_version=self.pick((None, 3, "v3")))  # fmt: skip
        if rng.random() < 0.5:
            settings = {key: value for key, value in (
                ("ollamaUrl", "http://127.0.0.1:9"), ("model", "m"), ("timezone", "Asia/Amman"),
                ("contextTokens", 4096), ("2", "two"), ("planner", "ollama"),
            ) if rng.random() < 0.5}  # fmt: skip
            insert("platform_settings", workspace_id=ws, key="analytics", value_json=self.json(settings),
                   updated_by="owner", updated_at=NOW)  # fmt: skip
        if rng.random() < 0.6:
            keys = self.some(tuple(self.defaults["custom"]["capabilities"]), 6)
            policy: dict[str, Any] = {
                "revision": n(0, 9), "modes": {key: self.pick(("publish", "review", "hidden")) for key in keys},
            }  # fmt: skip
            if rng.random() < 0.5:
                policy["sqlAgentTemplate"] = rng.random() < 0.5
            insert("platform_settings", workspace_id=ws, key="builder_policy", value_json=self.json(policy),
                   updated_by="owner", updated_at=NOW)  # fmt: skip
        for i in range(n(0, 10)):
            who = self.pick(people)
            # A system principal's own rows too (no platform writes them): it has no memory whatever the store holds.
            owner_ref = self.pick((self.principal(ws, who, False)["id"], "system:service"))
            insert("memory_records", id=f"mem_{i}", workspace_id=ws,
                   memory_type=self.pick(("long_term", "episodic")), scope=self.pick(("user", "user", "team")),
                   owner_ref=owner_ref, bot_id="a0", collection=self.pick(NAMES), content=self.pick(NAMES),
                   content_hash="h", classification="internal", source_spaces_json="[]",
                   provenance_json=self.json(self._told(i, self.value())), confidence=self.pick((1.0, 0.1, 0.5, 2.0)),
                   status=self.pick(("active", "active", "deleted")), supersedes_id=None, created_by="x",
                   created_at=NOW, updated_at=self.time(), expires_at=self.pick((None, NOW)))  # fmt: skip
        runs = [f"run_{i}" for i in range(n(0, 6))]
        self.ids["runs"] = runs
        for run in runs:
            who = self.pick(people)
            asked = self.principal(ws, who, False)
            insert("workflow_runs", id=run, workspace_id=ws, orchestrator_bot_id="a0",
                   requested_by=who or "owner", principal_json=self.json(asked), goal=self.pick(NAMES),
                   pinned_json=self.json({"a0": 1, "10": 2, "2": 3}),
                   status=self.pick(("completed", "failed", "waiting_approval")),
                   error=self.pick((None, "boom")), created_at=self.time(), updated_at=NOW)  # fmt: skip
            for position in range(n(0, 3)):
                insert("workflow_steps", run_id=run, step_id=f"s{position}", position=n(0, 5), agent_bot_id="a0",
                       kind="sql_query", input_json="{}", depends_json=self.json(self.some(("s0", "s1"), 2)),
                       status="completed", attempts=n(0, 3), lease_until=None,
                       finding_id=self.pick((None, "f")), action_id=self.pick((None, "act_0")),
                       error=self.pick((None, "e")), updated_at=NOW)  # fmt: skip
                insert("workflow_checkpoints", run_id=run, step_id=self.pick((None, "s0")), state="x",
                       detail=self.pick(NAMES), at=NOW)  # fmt: skip
        for i in range(n(0, 8)):
            who = self.pick(people)
            label = who or "owner"
            if who and who.startswith("p_"):
                label = f"{who[2:]}@clinic.test"
            insert("action_receipts", id=f"act_{i}", workspace_id=ws, run_id=None, step_id=None, bot_id="a0",
                   tool_id=self.pick([*self.ids["tools"], "tool_gone"]),
                   status=self.pick(("done", "awaiting_approval", "rejected", "failed")), summary=self.pick(NAMES),
                   request_json="{}", result_json=self.pick(RESULTS), requested_by=label,
                   principal_json=self.json(self.principal(ws, who, False)),
                   decided_by=self.pick((None, "owner")), attempts=0, created_at=self.time(), updated_at=NOW)  # fmt: skip
            insert("follow_ups", id=f"act_{i}", workspace_id=ws, title=self.pick(NAMES), detail=self.pick(NAMES),
                   created_for=label, status="open", created_at=self.time())  # fmt: skip
        # Now and then more rows than a list answers at once (audit.ts caps at 500).
        for _ in range(620 if self.seed % 11 == 3 else n(0, 30)):
            insert("audit_events", workspace_id=ws, at=self.time(), actor=self.pick(EMAILS),
                   action=self.pick(("api.refused", "bot.publish")), target_kind=self.pick(("bot", "route", "\U0001f3e5")),
                   target_id=self.pick([*bot_ids, " a"]), outcome=self.pick(("allowed", "denied")),
                   detail_json=self.json(self.value()))  # fmt: skip
        nodes = ("everyone", "people", "team:team_0", "person:bob@clinic.test", "orchestrator:a0", "10", "2", "Z", "a")
        for node in self.some(nodes, 6):
            insert("access_map_layout", workspace_id=ws, node_key=node, x=self.pick((0.0, 1.5, -3.0, 1e21)),
                   y=self.pick((0.1, 7.0)), updated_by="owner", updated_at=NOW)  # fmt: skip
        for bot in self.some([*bot_ids, "gone"], 5):
            insert("access_map_orchestrators", workspace_id=ws, bot_id=bot, position=n(0, 2))
        if self.seed % 5 == 1:  # several published orchestrators, ranked against their ids' order
            for position, bot in enumerate(sorted(bot_ids, reverse=True)):
                config = json.loads(json.dumps(self.defaults["orchestrator"]))
                db.execute("DELETE FROM bot_publications WHERE bot_id = ?", (bot,))
                db.execute("DELETE FROM bot_config_versions WHERE bot_id = ?", (bot,))
                db.execute("DELETE FROM access_map_orchestrators WHERE bot_id = ?", (bot,))
                insert("bot_config_versions", workspace_id=ws, bot_id=bot, version=1, status="published",
                       config_json=self.json(config), config_hash="c", validation_json=None, validated_at=None,
                       note="", created_by="owner", created_at=NOW, published_by="owner", published_at=NOW)  # fmt: skip
                insert("bot_publications", bot_id=bot, workspace_id=ws, version=1, state="active",
                       updated_by="owner", updated_at=NOW)  # fmt: skip
                insert("access_map_orchestrators", workspace_id=ws, bot_id=bot, position=position)
        db.execute("COMMIT")
        db.close()

        documents = {
            bot: [{"id": f"d{i}", "name": self.pick(NAMES), "passages": ["p"] * n(0, 3)} for i in range(1, n(1, 4))]
            for bot in self.some(BOT_IDS, 6)
        }
        unusable = {
            reader_id(reader, self.clinic): self.some(bot_ids, 3)
            for reader in readers if rng.random() < 0.4
        }  # fmt: skip
        self.world = {
            "bots": bots, "secrets": secrets, "documents": documents, "unusable": unusable,
            "ownOnly": self.clinic or rng.random() < 0.2,
            "signIn": {"admins": ["boss@clinic.test", "owner@clinic.test"], "members": self.some(EMAILS[:6], 5)},
            "teamPeople": None if rng.random() < 0.6 else [
                {"email": "owner@clinic.test", "role": "owner"}, {"email": "boss@clinic.test", "role": "admin"},
                {"email": "bob@clinic.test", "role": "member"},
            ],
            "platformOwnerEmail": "boss@clinic.test",
            "clinic": self.clinic_world() if self.clinic else None,
            "failed": self.some(("old-1", "old_2"), 2) if rng.random() < 0.3 else [],
        }  # fmt: skip

    def clinic_world(self) -> dict[str, Any]:
        principals = {
            "s_admin": {"email": "s_admin@clinic.test", "admin": True},
            "s_demoted": {"email": "s_demoted@clinic.test", "admin": False},
            "s_member": {"email": "s_member@clinic.test", "admin": False},
        }
        directory = [
            {"email": email, "name": self.pick(NAMES), "role": self.pick(("owner", "admin", "member"))}
            for email in self.some(EMAILS, 5)
        ]
        return {"principals": principals, "directory": directory}

    def readers(self) -> list[dict[str, Any]]:
        """The readers of this state, as request-auth.ts describes them."""

        def session(name: str, scopes: list[str], **fields: object) -> dict[str, Any]:
            return {"kind": "session", "via": "bearer", "scopes": scopes, "session": {"id": name, **fields}}

        full = ["admin", "client"]
        readers: list[dict[str, Any]] = [
            {"kind": "loopback", "scopes": full},
            {"kind": "loopback", "scopes": ["client"], "trust": "service"},
            session("s_platform", full, email="Boss@clinic.test", membershipAuthority="team"),
            session("s_org", full, email="owner@clinic.test", membershipAuthority="team", teamRole="owner"),
            session("s_plain", ["client"], email=self.rng.choice(EMAILS[:4])),
        ]
        if self.clinic:
            readers += [
                session("s_admin", full, email="s_admin@clinic.test"),
                session("s_demoted", full, email="s_demoted@clinic.test"),
                session("s_member", ["client"], email="s_member@clinic.test"),
            ]
        return readers

    def paths(self) -> list[tuple[str, str]]:
        """Every served path over this state's ids (and some that are not there), each with a query."""
        rng = self.rng
        base = "/api/agent-platform/"
        bots = [*self.ids["bots"], "gone", "nobody"]
        connectors = [*self.ids["connectors"], "sc_gone"]
        snapshots = [*self.ids["snapshots"], "snap_gone"]
        some_bots = rng.sample(bots, min(3, len(bots)))
        tails = [
            "me/sql-agents", "me/memory", "me/actions", "me/runs", "me/follow-ups",
            *[f"me/access/{bot}" for bot in bots],
            "audit", "builder-policy", "capability-types", "overview", "knowledge-spaces", "tools", "teams", "runs",
            "actions", *[f"bots/{bot}" for bot in some_bots], *[f"bots/{bot}/versions" for bot in some_bots],
            *[f"bots/{bot}/published" for bot in some_bots],
            "sql/connectors", f"sql/connectors/{rng.choice(connectors)}/snapshots",
            *[f"sql/snapshots/{snapshot}" for snapshot in rng.sample(snapshots, min(2, len(snapshots)))],
            *[f"sql/snapshots/{rng.choice(snapshots)}/profiles/{obj}" for obj in ("dbo.vw_Daily", "Orders", "none")],
            "sql/proposals", "sql/mapping-sets", "analytics/settings", "analytics/history",
            *[f"runs/{run}" for run in [*self.ids["runs"][:3], "run_gone"]],
        ]  # fmt: skip
        paths = [(base + tail, "") for tail in tails]
        queries = (
            "?limit=1", "?limit=500", "?limit=501", "?limit=0", "?limit=-1", "?limit=+2", "?limit=%202%20",
            "?limit=0x3", "?limit=0b11", "?limit=1_0", "?limit=2.5", "?limit=1e400", "?limit=Infinity", "?before=3",
            "?before=3.5&limit=2", "?before=-1", "?before=abc", "?before=1e300", "?targetKind=bot",
            f"?targetKind=route&targetId={rng.choice(bots)}", "?targetKind=%F0%9F%8F%A5", "?targetId=+a",
            "?targetKind=&targetId=%ff", "?before=2&before=9&limit=3&limit=4", "?x=1&limit=%31",
        )  # fmt: skip
        paths += [(base + "audit", query) for query in rng.sample(queries, 8)]
        paths += [("/api/agent-platform/access-map", ""), ("/api/sqlserver-connections", "")]
        return paths


def person_key(email: str) -> str:
    digest = hashlib.sha256(f"email:{email.strip().lower()}".encode()).digest()
    return "p_" + base64.urlsafe_b64encode(digest).decode().rstrip("=")[:22]


def reader_id(reader: dict[str, Any], clinic: bool) -> str:
    """The principal id this reader has, for the host's `usable` rule."""
    if reader["kind"] == "loopback":
        return "system:service" if reader.get("trust") == "service" else "owner"
    session = reader["session"]
    if clinic and session["id"] in ("s_admin", "s_demoted", "s_member"):
        return f"p_{session['id']}"
    return person_key(session["email"])

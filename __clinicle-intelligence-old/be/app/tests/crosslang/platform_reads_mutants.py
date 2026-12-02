"""Deliberate bugs in the platform's reads (Slice 5d), each applied alone to a copy of the package: some request of
test_platform_reads_parity.py's corpus must then differ from the Node server's answer. (name, file, text, replacement)"""

# ruff: noqa: E501  (each bug is one line: the exact text and its replacement)

from __future__ import annotations

from typing import Final

_READS: Final = "agentplatform/reads.py"
_STORED: Final = "agentplatform/stored.py"

MUTANTS: Final[tuple[tuple[str, str, str, str], ...]] = (
    ('hasCredential always true', _READS, '"hasCredential": self.facts.credential("connectors", row["id"]),', '"hasCredential": True,'),
    ('hasSigningSecret from the config alone', _READS, '"hasSigningSecret": self.facts.credential("tools", row["id"]),', '"hasSigningSecret": "secretRef" in config,'),
    ('connections sorted by code point', _READS, 'locale_compare(js_to_string(a["name"]), js_to_string(b["name"])))', '(a["name"] > b["name"]) - (a["name"] < b["name"]))'),
    ('no run masking', _READS, '        if not self.reader.own_only or self._asked_by_reader(_RUN_ASKER, run["id"]):', '        if True:'),
    ('no action masking', _READS, '        if not self.reader.own_only or self._asked_by_reader(_ACTION_ASKER, action["id"]):', '        if True:'),
    ('follow-ups not filtered under own-only', _READS, 'return [row for row in rows if same(row["created_for"], self.reader.label)]', 'return list(rows)'),
    ('checkpoints of a masked run', _READS, 'platform.checkpoints(run_id) if seen is run else []', 'platform.checkpoints(run_id)'),
    ('restricted profiles keep their values', _READS, '_tier(connector["tier"]) != "restricted":', '_tier(connector["tier"]) != "never":'),
    ("the host's usable rule ignored", _READS, 'return self.platform.facts.usable(bot_id)  # the server answers for this reader alone', 'return True'),
    ("the host's untick ignored", _READS, 'return self.platform.facts.denied(kind, item_id)', 'return False'),
    ("a role's grant ignored", _READS, 'return self.platform.facts.granted(kind, item_id)', 'return False'),
    ('limit clamp of 1000', _READS, '1.0), 500.0)', '1.0), 1000.0)'),
    ('before is inclusive', _READS, '"id < ?"', '"id <= ?"'),
    ('an unknown team colour kept', _READS, 'row["color"] if row["color"] in GROUP_COLORS else None', 'row["color"]'),
    ('published before draft in a summary', _READS, 'chosen = draft if draft is not None else published', 'chosen = published if published is not None else draft'),
    ('an empty outcome kept', _READS, '**({"outcome": row["outcome"]} if js_truthy(row["outcome"]) else {}),', '**({"outcome": row["outcome"]} if row["outcome"] is not None else {}),'),
    ('settings defaults over stored', _READS, '{**defaults, **_object(parse_json(row["value_json"]))}', '{**_object(parse_json(row["value_json"])), **defaults}'),
    ('hidden bots in the overview', _READS, 'summary(platform, bot) for bot in platform.platform_bots() if not js_truthy(bot.get("hidden", UNDEFINED))', 'summary(platform, bot) for bot in platform.platform_bots()'),
    ('default bots listed', _READS, '            if not js_truthy(bot.get("isDefault", UNDEFINED))\n        ]', '        ]'),
    ('hidden bots on the map', _READS, 'if not js_truthy(bot.get("hidden", UNDEFINED)) and not js_truthy(bot.get("isDefault", UNDEFINED))', 'if not js_truthy(bot.get("isDefault", UNDEFINED))'),
    ('orchestrators ranked by id', _READS, 'ORDER BY position, bot_id', 'ORDER BY bot_id'),
    ('versions oldest first', _READS, 'AND bot_id = ? ORDER BY version DESC",', 'AND bot_id = ? ORDER BY version",'),
    ('seconds rounded to even', _READS, 'js_round(cast(float, connector["timeoutMs"]) / 1000)', 'round(cast(float, connector["timeoutMs"]) / 1000)'),
    ('the organization owner not told', _READS, 'templates = can_manage or (eligible and actor.get("organizationOwner") is True)', 'templates = can_manage'),
    ('any admin manages the policy', _READS, 'can_manage = eligible and actor.get("platformOwner") is True', 'can_manage = eligible'),
    ('a system principal has memory', _READS, 'if self.reader.principal["kind"] == "system":', 'if self.reader.principal["kind"] == "nobody":'),
    ('deleted memory listed', _READS, '"AND status = \'active\' ORDER BY updated_at DESC LIMIT 500",', '"ORDER BY updated_at DESC LIMIT 500",'),
    ('archived spaces in the overview', _READS, 'query = _ALL_SPACES if include_archived else _LIVE_SPACES', 'query = _ALL_SPACES'),
    ("another workspace's rows", _READS, '_RUNS: Final = "SELECT * FROM workflow_runs WHERE workspace_id = ?', '_RUNS: Final = "SELECT * FROM workflow_runs WHERE ? IS NOT NULL'),
    ('an empty url listed', _READS, '**({"url": url} if js_truthy(url) else {}),', '**({"url": url} if url is not UNDEFINED else {}),'),
    ("actions of others in a member's list", _READS, 'query, params = (_ACTIONS_OF, [requested_by]) if js_truthy(requested_by) else (_ACTIONS, [])', 'query, params = (_ACTIONS, [])'),
    ('every follow-up for a member', _READS, 'query, params = (_FOLLOW_UPS, []) if admin else (_FOLLOW_UPS_FOR, [self.reader.label])', 'query, params = (_FOLLOW_UPS, [])'),
    ('a disabled bot is still published', _READS, 'if publication is None or publication["state"] != "active":', 'if publication is None:'),
    ('a deleted bot still granted', _READS, 'return None if self.platform.bot(bot_id) is None else self.platform.published(bot_id)', 'return self.platform.published(bot_id)'),
    ('an unmissed column', _READS, 'if to_lower(column["name"]) not in columns_here', 'if column["name"] not in columns_here'),
    ('stored key order kept', _STORED, '        out: dict[str, Json] = {}\n        for name, field in fields:\n', '        out: dict[str, Json] = {}\n        for name, field in sorted(fields, key=lambda f: list(mapping).index(f[0]) if f[0] in mapping else len(fields)):\n'),
    ('defaults left out', _STORED, '            elif field.default is not None:\n                out[name] = field.default()\n', '            elif field.default is not None:\n                continue\n'),
    ('why an action was not sent left out', _READS, '                view["heldField"] = field\n', '                pass\n'),
    ('an unknown part told as why', _READS, 'if field in _HELD_FIELDS:', 'if field is not None:'),
    ('why an action was not sent told to others', _READS, 'seen = {key: value for key, value in action.items() if key != "heldField"}', 'seen = dict(action)'),
)  # fmt: skip

"""The deliberate bugs test_grants_parity.py puts into a copy of the agentplatform package, one at a time; each must
make some case of the corpus differ from Node's own answer. The first six are the Slice 5 spec's (step c): a
code-point sort, integer-like keys not first, `ensure_ascii`, Python's number text (`5.0`), team order and e-mail
case; the rest cover the collation's tie-break and Unicode version, `??` read as `or`, the shared-clinic rule, system
principals, the map's sort key, revision, stale orchestrator ranks and UTF-16 default sort, object keys, the runtime
tools' order, pinned versions, a host rule's answer, a host's untick and a role's grant of an item, and a group
membership kept for other groups.
Each bug is (file, text, replacement) edits, and each text must occur exactly once in its file, so a bug that
no longer applies fails loudly instead of passing. `COLLATION_MUTANTS` are collators Node does not run.
"""

from __future__ import annotations

from typing import Final

_BS: Final = chr(92)
_CANONICAL: Final = "    return cast(str, js_json_dumps(_sorted(value)))\n"


def _dump(numbers: str, items: str, strings: str) -> str:
    return (
        "    import json\n\n"
        "    def dump(item: Json) -> str:\n"
        "        if isinstance(item, dict):\n"
        f"            return '{{' + ','.join({strings}(key) + ':' + dump(inner) for key, inner in {items}) + '}}'\n"
        "        if isinstance(item, list):\n"
        "            return '[' + ','.join(dump(inner) for inner in item) + ']'\n"
        "        if isinstance(item, str):\n"
        f"            return {strings}(item)\n"
        f"        return {numbers}(item)\n\n"
        "    return dump(_sorted(value))\n"
    )


_JS: Final = "cast(str, js_json_dumps"
_JS_TEXT: Final = "(lambda text: cast(str, js_json_dumps(text)))"
_JS_VALUE: Final = "(lambda number: cast(str, js_json_dumps(number)))"
_JS_ITEMS: Final = "((key, item[key]) for key in js_keys(item))"

MUTANTS: dict[str, list[tuple[str, str, str]]] = {
    "canonical-code-point-sort": [
        (
            "registry.py",
            "js_sort(entries, lambda a, b: locale_compare(a[0], b[0]))",
            "entries.sort(key=lambda entry: entry[0])",
        ),
    ],
    "canonical-integer-keys-in-sort-order": [
        ("registry.py", _CANONICAL, _dump(_JS_VALUE, "item.items()", _JS_TEXT)),
    ],
    "canonical-ensure-ascii": [
        ("registry.py", _CANONICAL, _dump(_JS_VALUE, _JS_ITEMS, "(lambda text: json.dumps(text, ensure_ascii=True))")),
    ],
    "canonical-python-numbers": [
        ("registry.py", _CANONICAL, _dump("(lambda number: json.dumps(number))", _JS_ITEMS, _JS_TEXT)),
    ],
    "revision-teams-by-name": [
        (
            "access_map.py",
            'teams = sorted(parts["teams"], key=_by(lambda team: cast(str, team["id"])))',
            'teams = sorted(parts["teams"], key=_by(lambda team: cast(str, team["name"])))',
        ),
    ],
    "email-case-folded": [
        (
            "principal.py",
            "if js_truthy(email) and includes(people, email):",
            "if js_truthy(email) and includes([person.lower() for person in people], email.lower()):",
        ),
    ],
    "delegates-by-code-point": [
        (
            "authorization.py",
            "return locale_compare(name(a), name(b)) or locale_compare(a, b)",
            "return (name(a) > name(b)) - (name(a) < name(b)) or locale_compare(a, b)",
        ),
    ],
    "delegates-without-tie-break": [
        (
            "authorization.py",
            "return locale_compare(name(a), name(b)) or locale_compare(a, b)",
            "return locale_compare(name(a), name(b))",
        ),
    ],
    "nullish-read-as-or": [
        ("authorization.py", 'nullish(prop(space, "name"), space_id)', 'prop(space, "name") or space_id'),
    ],
    "own-only-ignored-for-history": [
        (
            "authorization.py",
            'history = "own" if own else caps["workflowContext"]["history"]',
            'history = caps["workflowContext"]["history"]',
        ),
    ],
    "system-keeps-memory-scopes": [
        (
            "authorization.py",
            'memory_scopes = [scope for scope in memory_scopes if not same(kind, "system")]',
            "memory_scopes = list(memory_scopes)",
        ),
    ],
    "map-sort-key-without-nul": [
        (
            "access_map.py",
            f"return f\"{{to_lower(cast(str, bot['name']))}}{_BS}u0000{{js_to_string(bot['id'])}}\"",
            "return f\"{to_lower(cast(str, bot['name']))}{js_to_string(bot['id'])}\"",
        ),
    ],
    "map-python-lower": [
        (
            "access_map.py",
            f"return f\"{{to_lower(cast(str, bot['name']))}}{_BS}u0000",
            f"return f\"{{cast(str, bot['name']).lower()}}{_BS}u0000",
        ),
    ],
    "revision-full-hex": [
        ("access_map.py", "hexdigest()[:32]", "hexdigest()"),
    ],
    "fingerprint-python-lower": [
        (
            "discovery.py",
            '[[to_lower(column["name"]), column_signature(column)]',
            '[[column["name"].lower(), column_signature(column)]',
        ),
    ],
    "fingerprint-columns-by-code-point": [
        (
            "discovery.py",
            'return locale_compare(a["name"], b["name"])',
            'return (a["name"] > b["name"]) - (a["name"] < b["name"])',
        ),
    ],
    "object-keys-not-folded": [
        (
            "authorization.py",
            'approved_names.update(sql_object_key(entry["name"]) for entry in found["definition"]["objects"])',
            'approved_names.update(entry["name"] for entry in found["definition"]["objects"])',
        ),
        ("authorization.py", "if sql_object_key(name) in approved_names]", "if name in approved_names]"),
    ],
    "runtime-tools-reordered": [
        ("authorization.py", '        *(["sql_schema"] if grants["mappingSets"] else []),\n', ""),
        (
            "authorization.py",
            '        *(["workflow_history"] if',
            '        *(["sql_schema"] if grants["mappingSets"] else []),\n        *(["workflow_history"] if',
        ),
    ],
    "pinned-without-live-publication": [
        ("authorization.py", "if pinned is not UNDEFINED and not js_truthy(sources.published(bot_id)):", "if False:"),
    ],
    "host-rule-coerced": [
        (
            "authorization.py",
            "return nullish(sources.usable(principal, bot_id) if sources.has_usable else UNDEFINED, True)",
            "return bool(sources.usable(principal, bot_id)) if sources.has_usable else True",
        ),
    ],
    "missing-teams-kept": [
        (
            "access_map.py",
            '"access": _without_missing_teams(config["access"], live) if js_truthy(config) else None,',
            '"access": config["access"] if js_truthy(config) else None,',
        ),
    ],
    "stale-orchestrator-ranks-kept": [
        (
            "access_map.py",
            "ranked = [bot_id for bot_id in reads.ranked() if includes(orchestrators, bot_id)]",
            "ranked = list(reads.ranked())",
        ),
    ],
    "default-sort-by-code-point": [
        (
            "access_map.py",
            "*sorted(defined, key=lambda value: utf16_key(js_to_string(value))),",
            "*sorted(defined, key=js_to_string),",
        ),
    ],
    "host-untick-ignored": [
        (
            "authorization.py",
            "return self.sources.has_denied and js_truthy(self.sources.denied(principal, kind, item_id))",
            "return False",
        ),
    ],
    "role-grant-ignored": [
        (
            "authorization.py",
            "return self.sources.has_granted and self.sources.granted(principal, kind, item_id) is True",
            "return False",
        ),
    ],
    "membership-kept-for-other-groups": [
        ("principal.py", "if last is not None and last[0] is teams and same(last[1], email):", "if last is not None:"),
    ],
}

# Collators that are not Node's: normalization off, as ICU opens one; and another locale's tailoring.
COLLATION_MUTANTS: Final = ("collation-normalization-off", "collation-swedish")

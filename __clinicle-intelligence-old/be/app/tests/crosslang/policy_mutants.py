"""The deliberate bugs test_policy_parity.py puts into a copy of one port module at a time; each must make some answer
differ from Node's. Each bug names its module and a list of (text, replacement) pairs, and each text must occur
exactly once in that module, so a bug that no longer applies fails loudly instead of passing."""

from __future__ import annotations

MUTANTS: dict[str, tuple[str, list[tuple[str, str]]]] = {
    # Parsing the administrator and data-folder files.
    "administrator-version-1": ("policy", [('        "version": z.literal(2),', '        "version": z.literal(1),')]),
    "administrator-not-strict": (
        "policy",
        [('    },\n    mode="strict",\n)\n_DATA', '    },\n    mode="strip",\n)\n_DATA')],
    ),
    "instance-not-strict": ("policy", [('                    mode="strict",', '                    mode="strip",')]),
    "id-up-to-129": (
        "policy",
        [
            (
                '"id": z.string(z.min_length(1), z.max_length(128)),',
                '"id": z.string(z.min_length(1), z.max_length(129)),',
            )
        ],
    ),
    "id-length-in-utf16-units": (
        "policy",
        [
            (
                '"id": z.string(z.min_length(1), z.max_length(128)),',
                '"id": z.string(z.min_length(1), z.check(lambda v: len(str(v).encode("utf-16-le")) <= 256, "big")),',
            )
        ],
    ),
    "origin-up-to-301": ("policy", [("z.string(z.max_length(300),", "z.string(z.max_length(301),")]),
    "origin-compared-ignoring-case": (
        "policy",
        [
            (
                "parsed is not None and parsed.origin == origin",
                "parsed is not None and parsed.origin.lower() == origin.lower()",
            )
        ],
    ),
    "instances-up-to-201": ("policy", [("                maximum=200,", "                maximum=201,")]),
    "bom-stripped": (
        "policy",
        [("        return js_json_loads(body)", '        return js_json_loads(body.lstrip("\\ufeff"))')],
    ),
    "local-pins-approved": ("policy", [('if pin["destination"] == "hosted"]', 'if pin["destination"] != "none"]')]),
    # Tightening and the reader.
    "lower-raises": ("policy", [("ranked < base else left", "ranked > base else left")]),
    "invalid-restriction-drops-pins": (
        "policy",
        [
            (
                '**_kept(base, "pinned"), **_kept(base, "documents")}',
                '**_kept(base, "documents")}',
            )
        ],
    ),
    "empty-approved-list-ignored": ("policy", [("        if js_truthy(approved)", "        if approved")]),
    "restriction-only-keeps-approvals": (
        "policy",
        [
            (
                '        "approvedInstances": [],\n        **_kept(',
                '        "approvedInstances": administrator.get("approvedInstances", []),\n        **_kept(',
            )
        ],
    ),
    "enforced-without-protection": ("policy", [("        elif protected:", "        elif True:")]),
    "fingerprint-without-kept-sha": ("policy", [("{data_folder}:{kept_sha}", "{data_folder}:")]),
    "restriction-forgotten-after-deletion": (
        "policy",
        [
            (
                "last: dict[str, object] | None = dict(kept) if kept is not None else None",
                "last: dict[str, object] | None = None",
            )
        ],
    ),
    "unusable-data-folder-file-is-absent": (
        "policy",
        [('return {"state": "absent" if error.errno == errno.ENOENT else "unusable"}', 'return {"state": "absent"}')],
    ),
    # Decisions.
    "any-other-purpose-is-the-knowledge-base": (
        "policy",
        [("_ALLOWANCE.get(purpose) if", '_ALLOWANCE.get(purpose, "knowledgeBase") if')],
    ),
    "empty-pins-ignored": ("policy", [("    if js_truthy(pinned):", "    if pinned:")]),
    "pin-origin-not-compared": (
        "policy",
        [('if pin is None or not _same(_get(pin, "origin"), configured.get("origin", UNDEFINED)):', "if pin is None:")],
    ),
    # Speech: its allowance, the administrator's documents block, and a recording's decision over its hops.
    "speech-judged-as-conversations": (
        "policy",
        [("_ALLOWANCE.get(purpose) if", '_ALLOWANCE.get("conversation" if purpose == "speech" else purpose) if')],
    ),
    "speech-open-by-default": (
        "policy",
        [('"conversations": "any", "speech": "local-only"', '"conversations": "any", "speech": "any"')],
    ),
    "closed-policy-leaves-speech-open": (
        "policy",
        [('"conversations": "local-only", "speech": "local-only"', '"conversations": "local-only", "speech": "any"')],
    ),
    "data-folder-file-cannot-name-speech": (
        "policy",
        [('        "speech": z.optional(_ALLOW),\n        "approvedInstances"', '        "approvedInstances"')],
    ),
    "restriction-cannot-lower-speech": (
        "policy",
        [
            (
                "    for key in _ALLOWANCE.values():\n        tightened[key]",
                '    for key in ("knowledgeBase", "conversations"):\n        tightened[key]',
            )
        ],
    ),
    "invalid-restriction-drops-documents": ("policy", [(', **_kept(base, "documents")}', "}")]),
    "unprotected-drops-documents": ("policy", [('        **_kept(administrator, "documents"),\n', "")]),
    "empty-documents-block-dropped": (
        "policy",
        [('**_kept(data, "documents"),', '**({"documents": data["documents"]} if data.get("documents") else {}),')],
    ),
    "retention-from-zero": ("policy", [("return 1 <= cast(", "return 0 <= cast(")]),
    "retention-up-to-3651": ("policy", [("<= 3650\n", "<= 3651\n")]),
    "retention-fraction-allowed": ("policy", [("z.number(z.whole(), z.check(", "z.number(z.check(")]),
    "sandbox-switched-on-allowed": ("policy", [("z.optional(z.literal(False))", "z.optional(z.boolean())")]),
    "documents-not-strict": (
        "policy",
        [('                },\n                mode="strict",', '                },\n                mode="strip",')],
    ),
    "speech-row-names-the-first-hop": (
        "policy",
        [("decisions, hops[refused][0], decisions[refused]", "decisions, hops[0][0], decisions[refused]")],
    ),
    "speech-last-refusal-named": (
        "policy",
        [
            (
                'enumerate(decisions) if not one["allowed"]), None)',
                'reversed([*enumerate(decisions)]) if not one["allowed"]), None)',
            )
        ],
    ),
    "speech-hosted-hop-ignored": ("policy", [("next(hosted, decisions[0])", "decisions[0]")]),
    "speech-local-never-local": (
        "destination",
        [('frozenset({"openai-compat", "speech-local"})', 'frozenset({"openai-compat"})')],
    ),
    # Destinations.
    "ipv6-loopback-hosted": (
        "destination",
        [
            (
                '_LOOPBACK: Final = frozenset({"localhost", "127.0.0.1", "[::1]", "::1"})',
                '_LOOPBACK: Final = frozenset({"localhost", "127.0.0.1"})',
            )
        ],
    ),
    "credentials-ignored": (
        "destination",
        [("        and not parsed.username\n        and not parsed.password\n", "")],
    ),
    "cloud-anywhere": (
        "destination",
        [('    return len(text) == len(_CLOUD) or text[-len(_CLOUD) - 1] in ":-"', "    return True")],
    ),
    "python-strip-for-trim": (
        "destination",
        [("trimmed = js_trim(display_name) if", "trimmed = display_name.strip() if")],
    ),
    "base-url-first": (
        "destination",
        [
            (
                "    if isinstance(url, str):\n        return url\n"
                "    return base_url if isinstance(base_url, str) else None",
                "    if isinstance(base_url, str):\n        return base_url\n"
                "    return url if isinstance(url, str) else None",
            )
        ],
    ),
    "driver-case-insensitive": (
        "destination",
        [("driver in _SENDS_TO_CONFIGURED_URL", "driver.lower() in _SENDS_TO_CONFIGURED_URL")],
    ),
    "no-usv-conversion": (
        "destination",
        [("        return ada_url.URL(usv(text))", "        return ada_url.URL(text)")],
    ),
    # Trust.
    "python-realpath": (
        "trust",
        [
            (
                "    try:\n        real = realpath(path)\n    except",
                "    try:\n        real = os.path.realpath(path)\n    except",
            )
        ],
    ),
    "stat-follows-symlinks": (
        "trust",
        [("    return os.lstat(system_path(path))", "    return os.stat(system_path(path))")],
    ),
    "others-write-ignored": ("trust", [("        or (info.st_mode & 0o002) != 0\n", "")]),
    "group-write-ignored": (
        "trust",
        [("        or ((info.st_mode & 0o020) != 0 and info.st_gid in identity.groups)\n", "")],
    ),
    "every-lstat-error-missing": (
        "trust",
        [
            (
                'return _untrusted("missing" if error.errno == errno.ENOENT else "unreadable")',
                'return _untrusted("missing")',
            )
        ],
    ),
    "writable-checked-before-file-type": (
        "trust",
        [
            (
                '        if not stat.S_ISREG(info.st_mode):\n            return _untrusted("not-a-file")\n'
                '        if writable_by(info, identity):\n            return _untrusted("writable-by-server")\n',
                '        if writable_by(info, identity):\n            return _untrusted("writable-by-server")\n'
                '        if not stat.S_ISREG(info.st_mode):\n            return _untrusted("not-a-file")\n',
            )
        ],
    ),
    # Node's path functions.
    "python-dirname": (
        "jspath",
        [
            (
                '    """`path.posix.dirname`."""\n',
                '    """`path.posix.dirname`."""\n    return __import__("posixpath").dirname(path)\n',
            )
        ],
    ),
    # The install's conversations setting.
    "invalid-conversations-setting-opens": (
        "policy",
        [
            (
                '_lower(defaults["conversations"], "local-only" if allowance',
                '_lower(defaults["conversations"], "any" if allowance',
            )
        ],
    ),
    "conversations-setting-case-blind": (
        "policy",
        [
            (
                "return value if value in ALLOWANCES else INVALID",
                "return value.lower() if value.lower() in ALLOWANCES else INVALID",
            )
        ],
    ),
    "empty-conversations-setting-is-invalid": (
        "policy",
        [("    conversations_setting = conversations_setting or None\n", "")],
    ),
    "administrator-file-ignores-conversations-setting": (
        "policy",
        [("parsed = parse_administrator_policy(content, defaults)", "parsed = parse_administrator_policy(content)")],
    ),
    "conversations-setting-left-out-of-fingerprint": (
        "policy",
        [('setting_part = "" if setting is None else f":conversations={setting}"', 'setting_part = ""')],
    ),
    "python-join": (
        "jspath",
        [
            (
                '    """`path.posix.join`."""\n',
                '    """`path.posix.join`."""\n    return __import__("posixpath").join(*parts)\n',
            )
        ],
    ),
    "nul-cut-off": (
        "jspath",
        [('        raise ValueError("ERR_INVALID_ARG_VALUE")', '        path = path.split("\\0")[0]')],
    ),
}


def mutate(source: str, name: str) -> str:
    """A module's source with one deliberate bug in it."""
    for text, replacement in MUTANTS[name][1]:
        count = source.count(text)
        if count != 1:
            raise AssertionError(f"{name}: {text[:70]!r} occurs {count} times")
        source = source.replace(text, replacement)
    return source

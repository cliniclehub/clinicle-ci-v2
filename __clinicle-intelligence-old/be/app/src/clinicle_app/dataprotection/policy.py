"""The data-protection policy and its decisions, as the Node server reads and makes them.

A policy is the JSON object Node builds, with its keys in Node's order: `knowledgeBase`, `conversations` and `speech`
(an allowance each), `approvedInstances`, then `pinned`, `documents`, `unreadable`, `untrusted`, `enforced` and
`fingerprint` where set (`documents` follows the flag when a data-folder file that cannot be used tightens a policy).

`read_policy` is one read of `policyReader` from what that read found (the administrator file's trust and text, the
enforcing code's protection, the data-folder file, and the restriction kept from an earlier read), so the shadow can
check a read Node made without reading anything itself. `PolicyReader` does the reading too: the Node server's own
reader is the only one whose answer is used, and this one runs only in parity tests.

A recording's hops (`speechHops`) are Node's to build: they hold the speech service's and the engine's whole URLs, which
never cross. `authorize_speech` is `authorizeSpeech` over each hop's instance and destination.
"""

from __future__ import annotations

import errno
import hashlib
import os
import stat
from collections.abc import Callable, Mapping, Sequence
from typing import Final, cast

from ..core import zodlike as z
from ..core.jscompat import UNDEFINED, JsonSyntaxError, js_json_loads, js_to_string, js_truthy, js_utf8, utf8_decode
from ..core.jspath import join, system_path
from .destination import Destination, parse_url
from .trust import TrustEnvironment, enforcing_code_protected, read_administrator_file, server_identity

Policy = dict[str, object]
Restriction = dict[str, object] | str

POLICY_FILE: Final = "data-protection.json"
ADMINISTRATOR_POLICY_FILE: Final = "/etc/clinicle-intelligence/data-protection.json"
ALLOWANCES: Final = ("any", "local-only", "approved")
INVALID: Final = "invalid"

_RANK: Final = {"local-only": 0, "approved": 1, "any": 2}
# guard.ts's ALLOWANCE: the policy key each purpose is judged by. Any other purpose has no allowance.
_ALLOWANCE: Final = {"knowledge-base": "knowledgeBase", "conversation": "conversations", "speech": "speech"}


def _origin_of_itself(value: object) -> bool:
    origin = cast(str, value)
    parsed = parse_url(origin)
    return parsed is not None and parsed.origin == origin


def _retention_in_range(value: object) -> bool:
    """`.min(1).max(3650)`."""
    return 1 <= cast(float, value) <= 3650


_ALLOW: Final = z.obj({"allow": z.enum(ALLOWANCES)}, mode="strict")
_ADMINISTRATOR_FILE: Final = z.obj(
    {
        "version": z.literal(2),
        "knowledgeBase": z.optional(_ALLOW),
        "conversations": z.optional(_ALLOW),
        "speech": z.optional(_ALLOW),
        "instances": z.optional(
            z.array(
                z.obj(
                    {
                        "id": z.string(z.min_length(1), z.max_length(128)),
                        "origin": z.optional(z.string(z.max_length(300), z.check(_origin_of_itself, "Invalid input"))),
                        "destination": z.enum(("local", "hosted")),
                    },
                    mode="strict",
                ),
                maximum=200,
            )
        ),
        "documents": z.optional(
            z.obj(
                {
                    "retentionDays": z.optional(z.number(z.whole(), z.check(_retention_in_range, "Invalid input"))),
                    "sandbox": z.optional(z.literal(False)),
                },
                mode="strict",
            )
        ),
    },
    mode="strict",
)
_DATA_FOLDER_FILE: Final = z.obj(
    {
        "version": z.literal(1),
        "knowledgeBase": z.optional(_ALLOW),
        "conversations": z.optional(_ALLOW),
        "speech": z.optional(_ALLOW),
        "approvedInstances": z.optional(z.array(z.string(z.min_length(1), z.max_length(128)), maximum=200)),
    },
    mode="strict",
)


def default_policy() -> Policy:
    return {"knowledgeBase": "local-only", "conversations": "any", "speech": "local-only", "approvedInstances": []}


def _closed_policy(flag: str) -> Policy:
    """Every purpose local-only: `UNREADABLE_POLICY` ("unreadable") and `UNTRUSTED_POLICY` ("untrusted")."""
    return {
        "knowledgeBase": "local-only", "conversations": "local-only", "speech": "local-only", "approvedInstances": [],
        flag: True,
    }  # fmt: skip


def _kept(policy: Mapping[str, object], key: str) -> dict[str, object]:
    """`...(policy[key] ? {[key]: policy[key]} : {})`."""
    value = policy.get(key, UNDEFINED)
    return {key: value} if js_truthy(value) else {}


def _same(left: object, right: object) -> bool:
    """`===` between two values read from JSON."""
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    if isinstance(left, int | float) and isinstance(right, int | float):
        return left == right
    return type(left) is type(right) and left == right


def _includes(items: Sequence[object], value: object) -> bool:
    """`Array.prototype.includes`, whose SameValueZero is `===` but for NaN."""
    return any(_same(item, value) or (item != item and value != value) for item in items)


def _rank(allowance: object) -> int | None:
    return _RANK.get(allowance) if isinstance(allowance, str) else None


def _lower(left: object, right: object) -> object:
    if not js_truthy(right):
        return left
    ranked, base = _rank(right), _rank(left)
    return right if ranked is not None and base is not None and ranked < base else left


def _get(value: object, key: str) -> object:
    return cast(Mapping[str, object], value).get(key, UNDEFINED) if isinstance(value, dict) else UNDEFINED


def _allow_of(restriction: Mapping[str, object], key: str) -> object:
    return _get(restriction.get(key, UNDEFINED), "allow")


def _parse_json(body: str) -> object:
    try:
        return js_json_loads(body)
    except JsonSyntaxError:
        return UNDEFINED


def parse_administrator_policy(body: str, defaults: Policy | None = None) -> Policy:
    """`parseAdministratorPolicy`: an allowance the file leaves out is `defaults`' (the install's default policy)."""
    parsed = _ADMINISTRATOR_FILE(_parse_json(body))
    if parsed.issues:
        return _closed_policy("unreadable")
    data = cast(dict[str, object], parsed.value)
    pinned = cast(list[dict[str, object]], data.get("instances", []))
    defaults = default_policy() if defaults is None else defaults
    allowances = {key: _allow_of(data, key) for key in _ALLOWANCE.values()}
    return {
        **{key: defaults[key] if allow is UNDEFINED else allow for key, allow in allowances.items()},
        "approvedInstances": [pin["id"] for pin in pinned if pin["destination"] == "hosted"],
        "pinned": pinned,
        **_kept(data, "documents"),
    }


def parse_restriction(body: str) -> Restriction:
    """`parseRestriction`: the data-folder file as zod parses it, or "invalid"."""
    parsed = _DATA_FOLDER_FILE(_parse_json(body))
    return INVALID if parsed.issues else cast(dict[str, object], parsed.value)


def tighten(base: Policy, restriction: Restriction | None) -> Policy:
    """`tighten`."""
    if restriction is None:
        return base
    if restriction == INVALID:
        return {**_closed_policy("unreadable"), **_kept(base, "pinned"), **_kept(base, "documents")}
    fields = cast(dict[str, object], restriction)
    approved = fields.get("approvedInstances", UNDEFINED)
    base_approved = cast(list[object], base.get("approvedInstances"))
    tightened = dict(base)
    for key in _ALLOWANCE.values():
        tightened[key] = _lower(base.get(key, UNDEFINED), _allow_of(fields, key))
    tightened["approvedInstances"] = (
        [one for one in base_approved if _includes(cast(list[object], approved), one)]
        if js_truthy(approved)
        else base_approved
    )
    return tightened


def parse_policy(body: str) -> Policy:
    """`parsePolicy`."""
    return tighten(default_policy(), parse_restriction(body))


def conversations_setting_of(value: str) -> str:
    """`conversationsSettingOf`: the install's conversations setting as an allowance, or "invalid"."""
    return value if value in ALLOWANCES else INVALID


def install_defaults(setting: str | None) -> Policy:
    """`installDefaults`: the default policy, its conversations lowered to the install's setting (local-only for a value
    that is not an allowance; an empty one is no setting, as with OMB_DATA_PROTECTION_POLICY). It never raises
    anything."""
    defaults = default_policy()
    if not setting:
        return defaults
    allowance = conversations_setting_of(setting)
    lowered = _lower(defaults["conversations"], "local-only" if allowance == INVALID else allowance)
    return {**defaults, "conversations": lowered}


def restriction_only(administrator: Policy, defaults: Policy | None = None) -> Policy:
    """`restrictionOnly`: an administrator policy whose approvals cannot be relied on, kept as a restriction."""
    defaults = default_policy() if defaults is None else defaults
    return {
        **{key: _lower(defaults[key], administrator.get(key, UNDEFINED)) for key in _ALLOWANCE.values()},
        "approvedInstances": [],
        **_kept(administrator, "pinned"),
        **_kept(administrator, "documents"),
    }


def digest(text: str) -> str:
    """SHA-256 of a JavaScript string's UTF-8, in hex."""
    return hashlib.sha256(js_utf8(text)).hexdigest()


def read_policy(
    administrator: Mapping[str, object],
    overridden: bool,
    code: Mapping[str, object],
    file: Mapping[str, object],
    kept: Mapping[str, object] | None,
    conversations_setting: str | None = None,
) -> tuple[Policy, dict[str, object], dict[str, object] | None]:
    """One read of `policyReader`: the policy with its fingerprint, the change it reports, and the restriction kept
    for later reads (`{"restriction", "sha"}`, or None).

    `administrator` is what readAdministratorFile returned (for the override when `overridden`), `code` what
    enforcingCodeProtected returned, `file` what the data-folder file read gave (`{"state": "absent" | "unusable"}` or
    `{"state": "read", "content"}`), `kept` the restriction an earlier read kept, and `conversations_setting` the
    install's conversations setting (`OMB_DATA_PROTECTION_CONVERSATIONS`) as given, or None while it is unset (empty is
    unset too).
    """
    conversations_setting = conversations_setting or None
    defaults = install_defaults(conversations_setting)
    protected = js_truthy(code.get("protected", UNDEFINED))
    code_state = "protected" if protected else f"unprotected:{js_to_string(code.get('reason', UNDEFINED))}"
    admin_sha = ""
    base: Policy
    if js_truthy(administrator.get("trusted", UNDEFINED)):
        content = cast(str, administrator.get("content"))
        admin_sha = digest(content)
        parsed = parse_administrator_policy(content, defaults)
        unreadable = js_truthy(parsed.get("unreadable", UNDEFINED))
        administrator_state = "invalid" if unreadable else "trusted"
        if unreadable:
            base = parsed
        elif protected:
            base = {**parsed, "enforced": True}
        else:
            base = restriction_only(parsed, defaults)
    elif administrator.get("reason") == "missing" and not overridden:
        base = defaults
        administrator_state = "absent"
    else:
        base = _closed_policy("untrusted")
        administrator_state = f"untrusted:{js_to_string(administrator.get('reason', UNDEFINED))}"
    state = file.get("state")
    last: dict[str, object] | None = dict(kept) if kept is not None else None
    if state == "read":
        content = cast(str, file.get("content"))
        last = {"restriction": parse_restriction(content), "sha": digest(content)}
        data_folder = "invalid" if last["restriction"] == INVALID else "valid"
    elif state == "unusable":
        last = {"restriction": INVALID, "sha": "unusable"}
        data_folder = "invalid"
    else:
        data_folder = "kept-after-deletion" if last is not None else "absent"
    policy = tighten(base, cast(Restriction, last["restriction"]) if last is not None else None)
    kept_sha = cast(str, last["sha"]) if last is not None else ""
    setting = None if conversations_setting is None else conversations_setting_of(conversations_setting)
    setting_part = "" if setting is None else f":conversations={setting}"
    fingerprint = digest(f"{administrator_state}:{admin_sha}:{code_state}:{data_folder}:{kept_sha}{setting_part}")[:16]
    change: dict[str, object] = {
        "fingerprint": fingerprint, "administrator": administrator_state, "code": code_state, "dataFolder": data_folder,
        **({} if setting is None else {"conversationsSetting": setting}),
    }  # fmt: skip
    return {**policy, "fingerprint": fingerprint}, change, last


def read_own_file(path: str) -> dict[str, object]:
    """`readOwnFile`: the data-folder file opened without following a symlink."""
    try:
        fd = os.open(system_path(path), os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as error:
        return {"state": "absent" if error.errno == errno.ENOENT else "unusable"}
    except ValueError:
        return {"state": "unusable"}
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return {"state": "unusable"}
        chunks: list[bytes] = []
        while chunk := os.read(fd, 65_536):
            chunks.append(chunk)
        return {"state": "read", "content": utf8_decode(b"".join(chunks), strip_bom=False)}
    except OSError:
        return {"state": "unusable"}
    finally:
        os.close(fd)


class PolicyReader:
    """`policyReader(options)`: each call reads both files again and returns the policy with its fingerprint, and
    `on_change` hears each fingerprint that differs from the last."""

    def __init__(
        self,
        data_dir: str,
        *,
        administrator_file: str = ADMINISTRATOR_POLICY_FILE,
        administrator_override: str | None = None,
        identity: TrustEnvironment | None = None,
        code_protection: Callable[[], Mapping[str, object]] | None = None,
        enforcing_paths: Sequence[str] = (),
        conversations_setting: str | None = None,
        on_change: Callable[[dict[str, object]], None] | None = None,
    ) -> None:
        self._own = join(data_dir, POLICY_FILE)
        self._administrator_file = administrator_file
        self._override = administrator_override
        self._identity = identity
        self._code_protection = code_protection
        self._enforcing_paths = tuple(enforcing_paths)
        self._conversations_setting = conversations_setting
        self._on_change = on_change
        self._kept: dict[str, object] | None = None
        self._fingerprint = ""

    def __call__(self) -> Policy:
        identity = self._identity or server_identity()
        built_in = read_administrator_file(self._administrator_file, identity)
        overridden = (
            not js_truthy(built_in.get("trusted", UNDEFINED))
            and built_in.get("reason") == "missing"
            and self._override is not None
        )
        administrator = read_administrator_file(cast(str, self._override), identity) if overridden else built_in
        code = (
            self._code_protection()
            if self._code_protection is not None
            else enforcing_code_protected(identity, self._enforcing_paths)
        )
        policy, change, self._kept = read_policy(
            administrator, overridden, code, read_own_file(self._own), self._kept, self._conversations_setting
        )
        if change["fingerprint"] != self._fingerprint:
            self._fingerprint = cast(str, change["fingerprint"])
            if self._on_change is not None:
                self._on_change(change)
        return policy


def decide(
    policy: Mapping[str, object], purpose: object, instance_id: object, configured: Destination
) -> dict[str, object]:
    """`decide`: `{"allowed": True, "destination"}` or `{"allowed": False, "destination", "reason"}`."""
    key = _ALLOWANCE.get(purpose) if isinstance(purpose, str) else None
    allowance = UNDEFINED if key is None else policy.get(key, UNDEFINED)
    if allowance == "any":
        return {"allowed": True, "destination": configured}
    destination = configured
    pinned = policy.get("pinned", UNDEFINED)
    if js_truthy(pinned):
        pin = next((one for one in cast(list[object], pinned) if _same(_get(one, "id"), instance_id)), None)
        if pin is None or not _same(_get(pin, "origin"), configured.get("origin", UNDEFINED)):
            return {"allowed": False, "destination": {**configured, "kind": "hosted"}, "reason": "not-pinned"}
        destination = {**configured, "kind": _get(pin, "destination")}
    if destination.get("kind") == "local":
        return {"allowed": True, "destination": destination}
    approved = cast(list[object], policy.get("approvedInstances"))
    if allowance == "approved" and _includes(approved, instance_id):
        return {"allowed": True, "destination": destination}
    if js_truthy(policy.get("unreadable", UNDEFINED)):
        reason = "policy-unreadable"
    elif js_truthy(policy.get("untrusted", UNDEFINED)):
        reason = "policy-untrusted"
    else:
        reason = "local-only" if allowance == "local-only" else "not-approved"
    return {"allowed": False, "destination": destination, "reason": reason}


def authorize_speech(
    policy: Mapping[str, object], hops: Sequence[tuple[object, Destination]]
) -> tuple[list[dict[str, object]], object, dict[str, object]]:
    """`authorizeSpeech` over each hop's instance and destination (at least one hop): every hop's decision, the instance
    the audit row names (the first refused hop's, else the first hop's) and the decision given (the first refused
    hop's, else that of the first whose destination is hosted, else the first hop's)."""
    decisions = [decide(policy, "speech", instance_id, configured) for instance_id, configured in hops]
    refused = next((index for index, one in enumerate(decisions) if not one["allowed"]), None)
    if refused is not None:
        return decisions, hops[refused][0], decisions[refused]
    hosted = (one for one in decisions if _get(one["destination"], "kind") == "hosted")
    return decisions, hops[0][0], next(hosted, decisions[0])

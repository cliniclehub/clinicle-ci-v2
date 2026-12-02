"""Both runtimes over policy_corpus.py and policy_trees.py: Node's own code through policy_driver.ts, and the port (or
a copy of one of its modules with a deliberate bug in it) in this process. Shared by test_policy_parity.py's checks
and its deliberate bugs."""

from __future__ import annotations

import importlib.util
import json
import math
import os
import random
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from types import ModuleType
from typing import IO, Any, Final, cast

from clinicle_app.core import jspath
from clinicle_app.core.jscompat import UNDEFINED, js_json_dumps, js_utf8
from clinicle_app.dataprotection import destination, policy, trust
from clinicle_app.shadow import compare_policy

from . import policy_corpus as corpus
from . import policy_trees as trees

HERE = Path(__file__).parent
DRIVER = HERE / "policy_driver.ts"
BATCH = 4_000
SPECIAL: dict[str, object] = {"undefined": UNDEFINED, "NaN": math.nan, "-0": -0.0}


def revive(value: object) -> object:
    """A value as the driver revives it: {"$js": name} is the value JSON cannot carry."""
    if isinstance(value, list):
        return [revive(item) for item in cast(list[object], value)]
    if not isinstance(value, dict):
        return value
    table = cast(dict[str, object], value)
    if list(table) == ["$js"] and table["$js"] in SPECIAL:
        return SPECIAL[cast(str, table["$js"])]
    return {key: revive(item) for key, item in table.items()}


def answer(run: Callable[[], object]) -> str:
    """What the driver prints for one call: the JSON of what it returned, "undefined", or what it threw."""
    try:
        value = run()
    except Exception as error:
        return f"threw {type(error).__name__}"
    return "undefined" if value is UNDEFINED else cast(str, js_json_dumps(value))


def _plain(run: Callable[[], str]) -> str:
    """A path function's answer, which the driver prints as it is, or what it threw."""
    try:
        return run()
    except Exception as error:
        return f"threw {type(error).__name__}"


def identity_of(value: object) -> trust.TrustEnvironment:
    fields = cast(dict[str, object], revive(value))
    uid = fields["uid"]
    return trust.TrustEnvironment(
        None if uid is UNDEFINED else cast(int, uid),
        tuple(cast(list[int], fields["groups"])),
        cast(str, fields["platform"]),
    )


class Node:
    """Node's own code, one request a line."""

    def __init__(self, node: str) -> None:
        self.errors = tempfile.TemporaryFile()  # noqa: SIM115 (closed in close())
        env = {"HOME": tempfile.gettempdir(), "PATH": str(Path(node).parent)}
        self.process = subprocess.Popen(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.errors, env=env, cwd=HERE,
        )  # fmt: skip

    def ask(self, request: Mapping[str, Any]) -> Any:
        stdin, stdout = cast(IO[bytes], self.process.stdin), cast(IO[bytes], self.process.stdout)
        stdin.write(json.dumps(request).encode() + b"\n")
        stdin.flush()
        line = stdout.readline()
        if not line:
            self.errors.seek(0)
            raise AssertionError(f"the driver stopped: {self.errors.read().decode('utf-8', 'replace')[-3000:]}")
        reply = json.loads(line)
        if isinstance(reply, dict) and "error" in reply and len(cast(dict[str, object], reply)) == 1:
            raise AssertionError(f"the driver failed: {reply['error']}")
        return reply

    def close(self) -> None:
        cast(IO[bytes], self.process.stdin).close()
        self.process.wait(timeout=30)
        self.errors.close()


@dataclass
class Port:
    """The port's functions, from its modules or from copies of them with a deliberate bug."""

    policy: ModuleType = policy
    destination: ModuleType = destination
    trust: ModuleType = trust
    jspath: ModuleType = jspath


def load_variant(module: ModuleType, source: str) -> ModuleType:
    """`module` from `source`, in its own package (so relative imports resolve) under a name of its own."""
    name = f"{module.__name__}_variant_{abs(hash(source))}"
    path = Path(tempfile.mkdtemp(prefix="policy-variant-")) / f"{module.__name__.rsplit('.', 1)[-1]}.py"
    path.write_text(source, "utf-8")
    spec = importlib.util.spec_from_file_location(name, path, submodule_search_locations=None)
    assert spec is not None and spec.loader is not None
    variant = importlib.util.module_from_spec(spec)
    variant.__package__ = module.__package__
    sys.modules[name] = variant
    spec.loader.exec_module(variant)
    return variant


# The inputs.


@dataclass
class Pure:
    parse: list[str]
    tighten: list[list[object]]
    destination: list[list[object]]
    decide: list[list[object]]
    decide_for: list[list[object]]
    # authorizeSpeech's cases, [policy, target], and each case's hops as Node's speechHops builds them (node_pure).
    speech: list[list[object]]
    dirname: list[str]
    join: list[list[str]]
    speech_hops: list[list[dict[str, object]]] = field(default_factory=list[list[dict[str, object]]])

    def decide_for_entries(self) -> list[list[object]]:
        return [[case[3], case[4]] for case in self.decide_for]


def pure_corpus(seed: int, size: int) -> Pure:
    rng = random.Random(seed)
    parse = corpus.bodies(rng, size)
    administrators = [policy.parse_administrator_policy(text) for text in parse[: size // 4]]
    bases: list[dict[str, object]] = [policy.default_policy(), *[p for p in administrators if "pinned" in p]]
    bases += [{**base, "enforced": True} for base in bases[1:200]] + [policy.restriction_only(p) for p in bases[1:200]]
    bases += [policy.parse_policy(text) for text in parse[size // 4 : size // 4 + 400]]
    bases += [{**base, flag: True} for base in bases[:300] for flag in ("unreadable", "untrusted")][:400]
    tighten = [[rng.choice(bases), corpus.restriction(rng)] for _ in range(size // 2)]
    origins = [*corpus.ORIGINS_VALID, "null"]
    destination_cases = corpus.every_url_entry() + [[corpus.entry(rng), corpus.model(rng)] for _ in range(size)]
    configured = [corpus.destination(rng, origins) for _ in range(200)]
    configured += [destination.destination_of(revive(case[0]), revive(case[1])) for case in destination_cases[:300]]
    ids: list[object] = ["openai-main", "claude", "ollama", "groq", "unlisted", "helper:decider", ""]
    ids += corpus.SPEECH_IDS
    decide = [
        [rng.choice(bases), rng.choice(corpus.PURPOSES), rng.choice(ids), rng.choice(configured)]
        for _ in range(size + size // 2)
    ]  # fmt: skip
    decide_for = [
        [rng.choice(bases), rng.choice(corpus.PURPOSES), rng.choice(ids), corpus.entry(rng), corpus.model(rng)]
        for _ in range(size // 2)
    ]  # fmt: skip
    speech: list[list[object]] = [
        [corpus.speech_policy(rng) if rng.random() < 0.8 else rng.choice(bases), corpus.speech_target(rng)]
        for _ in range(size // 2)
    ]  # fmt: skip
    return Pure(
        parse, tighten, destination_cases, decide, decide_for, speech, list(corpus.PATHS), corpus.joins(rng, 2_000)
    )


def _batches(items: Sequence[Any]) -> Iterator[Sequence[Any]]:
    for start in range(0, len(items), BATCH):
        yield items[start : start + BATCH]


def node_projection(node: Node, cases: Sequence[list[object]]) -> list[list[str]]:
    """destinationOf for each entry and for it as the shadow projects it, in Node ("held back": one not sent)."""
    out: list[list[str]] = []
    for chunk in _batches(cases):
        out += node.ask({"op": "projection", "cases": list(chunk)})
    return out


def node_pure(node: Node, pure: Pure) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {name: [] for name in ("admin", "policy", "tighten", "destination", "decide")}
    out |= {"dirname": [], "join": [], "decideFor": [], "speech": []}
    empty: dict[str, list[object]] = {
        key: [] for key in ("parse", "tighten", "destination", "decide", "dirname", "join")
    }
    pure.speech_hops.clear()
    for chunk in _batches(pure.speech):
        for one in node.ask({"op": "speech", "cases": list(chunk)}):
            out["speech"].append(one["answer"])
            pure.speech_hops.append(one["hops"])
    for chunk in _batches(pure.parse):
        reply = node.ask({"op": "pure", **empty, "parse": list(chunk)})
        out["admin"] += [pair[0] for pair in reply["parse"]]
        out["policy"] += [pair[1] for pair in reply["parse"]]
    for key, name in (("tighten", "tighten"), ("destination", "destination"), ("decide", "decide")):
        for chunk in _batches(getattr(pure, name)):
            out[name] += node.ask({"op": "pure", **empty, key: list(chunk)})[key]
    reply = node.ask({"op": "pure", **empty, "dirname": pure.dirname, "join": pure.join})
    out["dirname"], out["join"] = reply["dirname"], reply["join"]
    for chunk in _batches(pure.decide_for):
        configured = node.ask({"op": "pure", **empty, "destination": [[case[3], case[4]] for case in chunk]})
        cases = [
            [case[0], case[1], case[2], json.loads(destination) if destination.startswith("{") else destination]
            for case, destination in zip(chunk, configured["destination"], strict=True)
        ]  # fmt: skip
        out["decideFor"] += node.ask({"op": "pure", **empty, "decide": cases})["decide"]
    return out


def _port_speech(port: Port, policy: object, hops: Sequence[Mapping[str, object]]) -> object:
    """The port's authorizeSpeech over Node's hops, shaped as the driver answers: the decision given, and the instance
    and destination the audit row names."""
    named = [(hop["id"], port.destination.destination_of(revive(hop["entry"]))) for hop in hops]
    _, instance_id, decision = port.policy.authorize_speech(revive(policy), named)
    return {"decision": decision, "instanceId": instance_id, "destination": decision["destination"]["kind"]}


def port_pure(port: Port, pure: Pure) -> dict[str, list[str]]:
    p, d = port.policy, port.destination
    assert len(pure.speech_hops) == len(pure.speech), "node_pure builds the hops the port is asked about"
    out: dict[str, list[str]] = {
        "admin": [answer(lambda text=text: p.parse_administrator_policy(text)) for text in pure.parse],
        "policy": [answer(lambda text=text: p.parse_policy(text)) for text in pure.parse],
        "tighten": [answer(lambda c=case: p.tighten(revive(c[0]), revive(c[1]))) for case in pure.tighten],
        "destination": [answer(lambda c=case: d.destination_of(*map(revive, c))) for case in pure.destination],
        "decide": [answer(lambda c=case: p.decide(revive(c[0]), c[1], c[2], revive(c[3]))) for case in pure.decide],
        "speech": [
            answer(lambda c=case, h=hops: _port_speech(port, c[0], h))
            for case, hops in zip(pure.speech, pure.speech_hops, strict=True)
        ],
        "dirname": [_plain(lambda path=path: port.jspath.dirname(path)) for path in pure.dirname],
        "join": [_plain(lambda parts=parts: port.jspath.join(*parts)) for parts in pure.join],
        "decideFor": [
            answer(lambda c=case: p.decide(revive(c[0]), c[1], c[2], d.destination_of(revive(c[3]), revive(c[4]))))
            for case in pure.decide_for
        ],
    }  # fmt: skip
    return out


@dataclass
class TrustCases:
    admin: list[list[object]] = field(default_factory=list[list[object]])
    code: list[list[object]] = field(default_factory=list[list[object]])


def trust_corpus(base: Path, count: int, seed: int) -> TrustCases:
    rng = random.Random(seed)
    cases = TrustCases()
    people = trees.identities()
    base.mkdir(parents=True, exist_ok=True)
    for index in range(count):
        tree = trees.build(base, index, rng)
        cases.admin += [[path, person] for path in tree.paths for person in people]
        cases.code += [[person, paths] for paths in tree.code_paths for person in people]
    return cases


def node_trust(node: Node, cases: TrustCases) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {"admin": [], "code": []}
    for chunk in _batches(cases.admin):
        out["admin"] += node.ask({"op": "trust", "admin": list(chunk), "code": []})["admin"]
    for chunk in _batches(cases.code):
        out["code"] += node.ask({"op": "trust", "admin": [], "code": list(chunk)})["code"]
    return out


def port_trust(port: Port, cases: TrustCases) -> dict[str, list[str]]:
    """The port's answers, from the driver's own folder: a relative path resolves against it, as for Node."""
    t = port.trust
    before = os.getcwd()
    os.chdir(HERE)
    try:
        return {
            "admin": [
                answer(lambda c=case: t.read_administrator_file(c[0], identity_of(c[1]))) for case in cases.admin
            ],
            "code": [answer(lambda c=case: t.enforcing_code_protected(identity_of(c[0]), c[1])) for case in cases.code],
        }
    finally:
        os.chdir(before)


# Readers over files that change between reads.


@dataclass
class Scenario:
    options: dict[str, object]
    steps: list[tuple[object, ...]]


CODE_PATHS: Final = ([], ["/bin/ls"], ["etc/admin.json"], ["data"], ["code/closed.js"], ["code/open.js"])
# The install's conversations setting (OMB_DATA_PROTECTION_CONVERSATIONS): unset, each allowance, an empty value (no
# setting, as unset) and values it does not know. Drawn from a generator of its own, so the scenarios' files and steps
# are what they were without it.
CONVERSATIONS_SETTINGS: Final = (
    None,
    None,
    None,
    "local-only",
    "local-only",
    "approved",
    "any",
    "Local-Only",
    "",
    " any",
    "local",
)


def scenarios(count: int, seed: int) -> list[Scenario]:
    rng = random.Random(seed)
    settings = random.Random(f"{seed}:conversations")
    people = trees.identities()[:3]
    out: list[Scenario] = []
    for _ in range(count):
        steps: list[tuple[object, ...]] = []
        if rng.random() < 0.6:
            steps += [("admin", corpus.valid_administrator(rng), rng.choice([0o644, 0o664])), ("read",)]
        for _ in range(rng.randrange(6, 16)):
            roll = rng.random()
            if roll < 0.3:
                steps.append(("own", corpus.body(rng, corpus.data_folder_value), rng.choice([0o600, 0o644, 0o000])))
            elif roll < 0.38:
                steps.append(("own-gone",))
            elif roll < 0.42:
                steps.append(("own-link",))
            elif roll < 0.45:
                steps.append(("own-dir",))
            elif roll < 0.62:
                text = (
                    corpus.valid_administrator(rng)
                    if rng.random() < 0.5
                    else corpus.body(rng, corpus.administrator_value)
                )
                steps.append(("admin", text, rng.choice([0o644, 0o664, 0o666])))
            elif roll < 0.67:
                steps.append(("admin-gone",))
            elif roll < 0.72:
                steps.append(("admin-folder", rng.choice([0o755, 0o775, 0o777])))
            if rng.random() < 0.7:
                steps.append(("read",))
        steps.append(("read",))
        override = rng.choice([None, None, "etc2/admin.json", "relative.json", "etc/admin.json", "missing/x.json"])
        out.append(Scenario({
            "administratorFile": rng.choice(["etc/admin.json", "missing/admin.json"]),
            "administratorOverride": override, "identity": rng.choice(people),
            "codePaths": rng.choice(CODE_PATHS), "conversationsSetting": settings.choice(CONVERSATIONS_SETTINGS),
        }, steps))  # fmt: skip
    return out


def _absolute(root: str, path: object) -> str:
    text = cast(str, path)
    return text if text.startswith("/") or text == "relative.json" else f"{root}/{text}"


def prepare(root: Path) -> None:
    if root.exists():
        trees.unlock(root)
        shutil.rmtree(root)
    for folder in ("data", "etc", "etc2", "elsewhere", "code"):
        (root / folder).mkdir(parents=True)
    (root / "elsewhere" / "target.json").write_text('{"version":1}')
    for name, mode in (("closed.js", 0o644), ("open.js", 0o666)):
        (root / "code" / name).write_text("export {};")
        (root / "code" / name).chmod(mode)


def apply(root: Path, step: tuple[object, ...]) -> None:
    own = root / "data" / "data-protection.json"
    kind = step[0]
    if kind in ("own", "own-gone", "own-link", "own-dir"):
        if own.is_symlink() or own.is_file():
            own.unlink()
        elif own.is_dir():
            own.rmdir()
    if kind == "own":
        own.write_bytes(js_utf8(cast(str, step[1])))
        own.chmod(cast(int, step[2]))
    elif kind == "own-link":
        os.symlink(root / "elsewhere" / "target.json", own)
    elif kind == "own-dir":
        own.mkdir()
    elif kind == "admin":
        for folder in ("etc", "etc2"):
            (root / folder).chmod(0o755)
            (root / folder / "admin.json").write_bytes(js_utf8(cast(str, step[1])))
            (root / folder / "admin.json").chmod(cast(int, step[2]))
    elif kind == "admin-gone":
        for folder in ("etc", "etc2"):
            (root / folder).chmod(0o755)
            (root / folder / "admin.json").unlink(missing_ok=True)
    elif kind == "admin-folder":
        (root / "etc").chmod(cast(int, step[1]))


@dataclass
class Read:
    policy: str
    changes: list[str]
    shown: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])


def _reader_options(root: str, options: Mapping[str, object]) -> dict[str, object]:
    override, setting = options["administratorOverride"], options.get("conversationsSetting")
    return {
        "dataDir": f"{root}/data", "administratorFile": _absolute(root, options["administratorFile"]),
        **({} if override is None else {"administratorOverride": _absolute(root, override)}),
        "identity": options["identity"],
        "codePaths": [_absolute(root, path) for path in cast(list[str], options["codePaths"])],
        **({} if setting is None else {"conversationsSetting": setting}),
    }  # fmt: skip


def port_reader(port: Port, root: str, options: Mapping[str, object]) -> tuple[Callable[[], object], list[str]]:
    shaped = _reader_options(root, options)
    changes: list[str] = []
    identity = identity_of(shaped["identity"])
    paths = cast(list[str], shaped["codePaths"])
    reader = port.policy.PolicyReader(
        cast(str, shaped["dataDir"]), administrator_file=cast(str, shaped["administratorFile"]),
        administrator_override=cast("str | None", shaped.get("administratorOverride")), identity=identity,
        code_protection=lambda: port.trust.enforcing_code_protected(identity, paths),
        conversations_setting=cast("str | None", shaped.get("conversationsSetting")),
        on_change=lambda change: changes.append(cast(str, js_json_dumps(change))),
    )  # fmt: skip
    return reader, changes


def run_scenarios(
    node: Node | None, port: Port, base: Path, cases: list[Scenario]
) -> tuple[list[list[Read]], list[list[Read]]]:
    """Each scenario's reads: Node's (when `node` is given) and the port's, over the same files."""
    node_reads: list[list[Read]] = []
    port_reads: list[list[Read]] = []
    for index, scenario in enumerate(cases):
        root = base / f"s{index}"
        prepare(root)
        if node is not None:
            node.ask({"op": "reader", "id": str(index), "options": _reader_options(str(root), scenario.options)})
        reader, changes = port_reader(port, str(root), scenario.options)
        ours: list[Read] = []
        theirs: list[Read] = []
        for step in scenario.steps:
            if step[0] != "read":
                apply(root, step)
                continue
            if node is not None:
                reply = node.ask({"op": "read", "id": str(index)})
                changed = [cast(str, js_json_dumps(change)) for change in reply["changes"]]
                theirs.append(Read(reply["policy"], changed, reply["shown"]))
            ours.append(Read(answer(reader), changes[:]))
            changes.clear()
        node_reads.append(theirs)
        port_reads.append(ours)
        trees.unlock(root)
    return node_reads, port_reads


def guard_calls(node: Node, cases: list[Scenario], seed: int, per: int) -> list[list[dict[str, Any]]]:
    """Node's guard over each scenario's final files: decide, authorizeHelper and authorizeKnowledge for generated
    entries and models, and authorizeSpeech for generated targets, with every comparison the shadow would send."""
    rng = random.Random(seed)
    out: list[list[dict[str, Any]]] = []
    ids = ["openai-main", "claude", "ollama", "groq", "unlisted", *corpus.SPEECH_IDS]
    for index in range(len(cases)):
        calls = [
            [rng.choice(["decide", "decide", "knowledge", "helper"]), rng.choice(corpus.GUARD_PURPOSES),
             rng.choice(ids), corpus.entry(rng), corpus.model(rng)]
            for _ in range(per)
        ]  # fmt: skip
        calls += [["speech", corpus.speech_target(rng)] for _ in range(per // 3)]
        out.append(node.ask({"op": "guard", "id": str(index), "calls": calls}))
    return out


def compared(shown: Sequence[Mapping[str, Any]]) -> tuple[int, int, list[tuple[list[str], str]]]:
    """compare_policy over what Node's shadow would send: how many were sent, how many held back, and each that
    differs with its parts."""
    sent = held = 0
    differing: list[tuple[list[str], str]] = []
    for one in shown:
        if one["held"]:
            held += 1
            continue
        sent += 1
        parts = compare_policy(cast(dict[str, object], json.loads(one["input"])))
        if parts:
            differing.append((parts, cast(str, one["input"])[:400]))
    return sent, held, differing

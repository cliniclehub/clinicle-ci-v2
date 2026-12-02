"""Seeded inputs for test_policy_parity.py: policy files, policies, restrictions, engine entries, models, URLs, paths
and identities, the same on every run."""

from __future__ import annotations

import json
import random
from collections.abc import Callable
from typing import Final

UNDEF: Final = {"$js": "undefined"}

ALLOWANCES: Final = ("any", "local-only", "approved")
ODD_ALLOWANCES: Final = ("everything", "Any", "LOCAL-ONLY", "local_only", "", "approved ", "toString", "__proto__")
ASTRAL: Final = "\U0001d538"
ARABIC: Final = "\u0628\u064a\u0627\u0646\u0627\u062a"

ORIGINS_VALID: Final = (
    "https://api.openai.com", "http://127.0.0.1:11434", "http://localhost:8080", "http://[::1]:11434",
    "https://api.groq.com", "http://xn--bc-uia.com", "https://a.com:8443", "http://192.168.1.20:11434",
    "https://" + "a" * 292, "http://localhost", "https://localhost:8443", "http://speech:8000", "http://stt:8000",
    "https://api.fish.audio", "http://127.0.0.1:8652", "http://127.0.0.1:8651",
)  # fmt: skip
ORIGINS_INVALID: Final = (
    "https://api.openai.com/", "HTTPS://API.OPENAI.COM", "https://user@x.com", "null", "blob:https://a.com/x",
    "http://\u00e4bc.com", "https://a.com:443", "http://a.com:80", "file:///x", "", " https://a.com",
    "https://" + "a" * 293, "http://127.1:11434", "ftp://a.com", "https://a.com?x", "https://a.com#x",
    "http://[0:0:0:0:0:0:0:1]", "ws://a.com", "https://a.com\t", "http://a.com\ud800",
)  # fmt: skip

LOOPBACK_URLS: Final = (
    "http://127.0.0.1:11434/v1", "http://localhost:11434/v1", "https://localhost:8443/v1", "http://[::1]:11434/v1",
    "http://LOCALHOST/v1", "http://localhost./v1", "http://127.1/v1", "http://0x7f.0.0.1/v1", "http://2130706433/",
    "http://[0:0:0:0:0:0:0:1]/", "http://%6c%6fcalhost/", "http://\uff4c\uff4f\uff43\uff41\uff4c\uff48\uff4f\uff53\uff54/",
    "http://127.0.0.2/", "http://user:pass@127.0.0.1:11434/v1", "http://user@localhost/", "http://:@localhost/",
    "http://:pw@localhost/", "ftp://localhost/", "ws://localhost/", "HTTP://127.0.0.1/", "file://localhost/x",
    "blob:http://localhost/x", " http://localhost/", "http://local\thost/", "http://localhost\n/",
    "http://localhost:99999/", "http://localhost:0/", "http://::1/", "http://[::1/", "localhost:11434",
    "127.0.0.1:11434", "//localhost/", "http:localhost", "http:/localhost", "http:\\\\localhost\\v1",
    "https://localhost:443/v1", "http://localhost:80/v1", "http://127.0.0.1\ud800/", "http://\u0000localhost/",
    "http://localhost/\ud800", "http://localhost?key=abc", "http://localhost/#frag", "HTTPS://[::1]:8/",
)  # fmt: skip
HOSTED_URLS: Final = (
    "https://api.openai.com/v1", "https://api.groq.com/openai/v1", "https://forwarder.example/v1",
    "http://192.168.1.20:11434/v1", "https://api.openai.com:443/v1", "https://xn--bc-uia.com/", "https://\u00e4bc.com/",
    "not a url", "", "   ", "https://", "mailto:x@y.z", "data:text/plain,hi", "javascript:alert(1)", "urn:x",
    "https://a.com:8443/x?y#z", "https://" + "a" * 300 + ".com/", ARABIC, "https://" + ARABIC + ".com/",
)  # fmt: skip
# Loopback lookalikes, and origins with odd hosts and ports: blob, backslashes, ports, IDNA, IPv4 and IPv6 spellings.
LOOKALIKE_URLS: Final = (
    "HtTp://LocalHost:11434/v1", "http://localhost.:80/", "http://0x7f.1/", "http://0177.0.0.1/", "http://127.0.0.1./",
    "http://[::1]:/", "http://[0::1]/", "http://[::0:1]/", "http://loc%61lhost/", "http://localhost%2e/",
    "http://127.0.0.1:65536/", "http://127.0.0.1:0/", "http:// localhost/", "http://localhost\\v1", "http:\\\\127.0.0.1\\",
    "http://\u2113ocalhost/", "http://local\u00adhost/", "http://localhost\u3002/", "http://LOCALHOST\uff0e/",
    "https://[::1]/", "http://127.0.0.1:11434/v1#\ud800", "http://localhost:/", "http://localhost:00080/",
    "  http://localhost/  ", "\thttp://localhost/\n", "http://localhost/%", "http://localhost/?\ud800",
    "HTTP://[::1]:11434/v1", "http://[::1%251]/", "http://[::127.0.0.1]/", "http://127.000.000.001/",
    "http://0x7F000001/", "http://017700000001/", "http://127.1.0.1/", "blob:http://127.0.0.1/x",
    "http://user:@localhost/", "http://@localhost/", "http://a@b@localhost/", "http://localhost@evil.com/",
    "http://evil.com#@localhost/", "http://evil.com\\@localhost/", "http://127.0.0.1\u0000/", "http://xn--localhost/",
    "http://localhost:8080:80/", "http://[::1]:65535/", "http://LoCaLhOsT\u3002\u3002/", "openai-compat://localhost/",
    "http://\uff11\uff12\uff17\uff0e\uff10\uff0e\uff10\uff0e\uff11/", "http://127.0.0.1\u2024/",
    "https://example.com.", "http://0.0.0.0", "http://[::]", "http://xn--a.com", "http://xn--", "http://xn--ls8h.la",
    "http://a_b.com", "http://-a-.com", "http://a..b", "https://xn--fa-hia.de", "http://[::ffff:7f00:1]",
    "http://[::ffff:127.0.0.1]", "https://a.com:65535", "https://a.com:0", "http://1.2.3.4", "http://01.2.3.4",
    "http://localhost.", "http://LOCALHOST", "http://%41.com", "http://a.com:080", "http://ex%00ample.com",
    "http://ab\u00adc.com", "http://xn--zca.com", "http://xn--1ug.com", "http://XN--ZCA.com", "http://xn--ab-.com",
    "http://" + "a" * 64 + ".com", "http://xn--53h.com", "http://\u2113ocalhost", "http://0x7f.1",
    "http://[1:2:3:4:5:6:7:8]", "http://[::1]", "http://a.com:65536", "https://a.com:443", "http://12345678901",
    "http://4294967295", "http://4294967296", "http://1.2.3", "http://1.2.3.4.5", "http://a.b.c.4", "http://a.1",
    "http://xn--ggle-0nda.com", "http://xn--g-xn--.com", "http://xn---.com", "http://\u0661.com",
    "blob:https://a.com:443/x", "blob:https://S3CRET.example/x", "blob:ftp://x/y", "blob:blob:https://a/x", "blob:",
    "blob:null", "file://localhost/x", "file:///etc/x", "foo://h:99/p", "https:api.example/v1", "http:localhost:11434",
    "https://proxy.example/0123456789abcdef0123456789abcdef/v1", "https://proxy.example/v1?key=Zx9Qw8Er7Ty6Ui5Op4As",
    "https://proxy.example/v1#access=Zx9Qw8Er7Ty6Ui5Op", "user:pw@localhost:11434", "//user:pw@localhost/",
    "http://user:pw@localhost:99999/", "http://user:pw@[::1/", "blob:http://user:pw@127.0.0.1/x", "http:user:pw@localhost/",
    "ws://localhost:11434/", "wss://[::1]/", "ftp://127.0.0.1/", "http://[::1]:11434", "https://LOCALHOST:443",
)  # fmt: skip

DRIVERS: Final = (
    "openai-compat",
    "openai-chat",
    "claude",
    "claudeAgent",
    "OpenAI-Compat",
    "openai-compat ",
    "speech-local",
    "speech-local",
    "Speech-Local",
    "speech-local ",
    "fish-audio",
    "ollama",
    "",
)
DISPLAY_NAMES: Final = (
    "Ollama",
    "",
    "  ",
    " Ollama ",
    "\u00a0Local\u2028",
    "\ufeffX\ufeff",
    "\u3000",
    ARABIC,
    ASTRAL * 3,
    "\u1680Local\u2000",
    "\u2001\u2002\u2003Local\u2004\u2005\u2006",
    "\u2007\u2008\u2009\u200aLocal\u202f\u205f",
    "\u180eLocal\u180e",
    "\u0085Local\u001c",
    "\u200bLocal\u200b",
)
MODELS: Final = (
    "llama3", "", "gpt-oss:120b-cloud", "x-cloud", "xcloud", "CLOUD", "Cloud", ":cloud", "-cloud", "cloud\n",
    "cloud ", "kimi-k2:1t-cloud", "qwen3:cloud", "a:b-cloud", "cloudy", "cl\u043eud", "-CLOUD", "x_cloud", "x.cloud",
    "x:clou", "\ud800cloud", ASTRAL + "-cloud", "cloud" + ASTRAL, "x/cloud", "a/b/cloud", "x\\cloud", "x cloud",
    "x|cloud", "x@cloud", "x=cloud",
)  # fmt: skip
ODD_MODELS: Final = (5, 0, None, True, False, ["x-cloud"], ["a", "b-cloud"], {}, 1e21)

PURPOSES: Final = ("knowledge-base", "conversation", "speech", "other", "", "toString", "__proto__")
GUARD_PURPOSES: Final = PURPOSES[:3]
ALLOWANCE_KEYS: Final = ("knowledgeBase", "conversations", "speech")
SPEECH_IDS: Final = ("speech:local", "speech:engine", "speech:fish")

# A recording's speech service and engine: loopback, compose names, hosted, and URLs whose path, query or fragment
# must never cross. The origins each hop may be pinned to follow.
SPEECH_URLS: Final = (
    "http://127.0.0.1:8652", "http://127.0.0.1:8651/v1", "http://speech:8000", "http://stt:8000/v1",
    "https://stt.example/v1", "http://speech:8000/", "http://localhost:8652/private-path?key=Zx9Qw8Er7Ty6Ui5Op4As",
    "http://stt:8000/v1#private-fragment", "http://[::1]:8652", "http://forwarder:8000", "",
)  # fmt: skip
SPEECH_ORIGINS: Final = {
    "speech:local": ("http://speech:8000", "http://127.0.0.1:8652"),
    "speech:engine": ("http://stt:8000", "http://127.0.0.1:8651"),
    "speech:fish": ("https://api.fish.audio", "http://127.0.0.1:9"),
}
# OMB_FISH_AUDIO_API as the server may find it: unset, empty, another place, trailing slashes, a user name, no URL.
FISH_APIS: Final = (
    None, "", "https://api.fish.audio", "https://proxy.example/fish///", "http://127.0.0.1:9/",
    "http://user:pw@127.0.0.1:9", "not a url",
)  # fmt: skip


def _id(rng: random.Random) -> object:
    return rng.choice([
        "openai-main", "claude", "ollama", "unlisted", "", "a", "x" * 128, "x" * 129, ASTRAL * 128, ASTRAL * 129,
        ASTRAL * 127 + "ab", ARABIC * 21, "\ud800", "id\u0000", "helper:decider", *SPEECH_IDS, 5, None, True,
    ])  # fmt: skip


def _allow(rng: random.Random) -> object:
    roll = rng.random()
    if roll < 0.75:
        return {"allow": rng.choice(ALLOWANCES)}
    return rng.choice([
        {"allow": rng.choice(ODD_ALLOWANCES)}, {}, {"allow": "any", "extra": 1}, None, "any", [], {"allow": None},
    ])  # fmt: skip


def _origin(rng: random.Random) -> object:
    roll = rng.random()
    if roll < 0.6:
        return rng.choice(ORIGINS_VALID)
    if roll < 0.95:
        return rng.choice(ORIGINS_INVALID)
    return rng.choice([1, None, ["https://a.com"]])


def _instance(rng: random.Random) -> dict[str, object]:
    item: dict[str, object] = {}
    keys = ["id", "origin", "destination"]
    rng.shuffle(keys)
    for key in keys:
        if key == "id" and rng.random() < 0.97:
            item["id"] = _id(rng) if rng.random() < 0.3 else rng.choice(["openai-main", "claude", "ollama", "groq"])
        elif key == "origin" and rng.random() < 0.7:
            item["origin"] = _origin(rng)
        elif key == "destination" and rng.random() < 0.97:
            item["destination"] = rng.choice(["local", "hosted"]) if rng.random() < 0.95 else rng.choice(["Local", ""])
    if rng.random() < 0.03:
        item[rng.choice(["extra", "__proto__", "url"])] = 1
    return item


# `documents` blocks zod refuses: a retention out of range, not whole or not a number; a sandbox that is not exactly
# false; an unknown key.
ODD_DOCUMENTS: Final[tuple[object, ...]] = (
    {"retentionDays": 0}, {"retentionDays": 3651}, {"retentionDays": 2.5}, {"retentionDays": -1},
    {"retentionDays": "3"}, {"retentionDays": None}, {"retentionDays": True}, {"retentionDays": 1e21},
    {"sandbox": True}, {"sandbox": 0}, {"sandbox": None}, {"sandbox": "false"}, {"extra": 1}, {"__proto__": 1},
    {"retentionDays": 1, "sandboxEnabled": False}, None, [], "x", 5, False,
)  # fmt: skip


def _documents(rng: random.Random) -> object:
    if rng.random() < 0.2:
        return rng.choice(ODD_DOCUMENTS)
    value: dict[str, object] = {}
    keys = ["retentionDays", "sandbox"]
    rng.shuffle(keys)
    for key in keys:
        if key == "retentionDays" and rng.random() < 0.6:
            value[key] = rng.choice([1, 2, 3.0, 30, 3649, 3650])
        elif key == "sandbox" and rng.random() < 0.5:
            value[key] = False
    return value


def administrator_value(rng: random.Random) -> dict[str, object]:
    value: dict[str, object] = {}
    keys = ["version", *ALLOWANCE_KEYS, "instances", "documents"]
    rng.shuffle(keys)
    for key in keys:
        if key == "version" and rng.random() < 0.97:
            value["version"] = 2 if rng.random() < 0.9 else rng.choice([1, 3, "2", 2.5, None, True])
        elif key in ALLOWANCE_KEYS and rng.random() < 0.6:
            value[key] = _allow(rng)
        elif key == "documents" and rng.random() < 0.3:
            value[key] = _documents(rng)
        elif key == "instances" and rng.random() < 0.8:
            count = rng.choice([0, 1, 2, 3, 5, 8]) if rng.random() < 0.97 else rng.choice([200, 201])
            value["instances"] = [_instance(rng) for _ in range(count)] if rng.random() < 0.98 else {"a": 1}
    if rng.random() < 0.03:
        value[rng.choice(["extra", "approvedInstances", "constructor", "__proto__"])] = []
    return value


def data_folder_value(rng: random.Random) -> dict[str, object]:
    value: dict[str, object] = {}
    keys = ["version", *ALLOWANCE_KEYS, "approvedInstances"]
    rng.shuffle(keys)
    for key in keys:
        if key == "version" and rng.random() < 0.97:
            value["version"] = 1 if rng.random() < 0.9 else rng.choice([2, "1", 1.5, None, 1e0])
        elif key in ALLOWANCE_KEYS and rng.random() < 0.6:
            value[key] = _allow(rng)
        elif key == "approvedInstances" and rng.random() < 0.6:
            count = rng.choice([0, 1, 2, 3]) if rng.random() < 0.97 else rng.choice([200, 201])
            ids = [
                rng.choice(["openai-main", "claude", "ollama"]) if rng.random() < 0.8 else _id(rng)
                for _ in range(count)
            ]
            value["approvedInstances"] = ids if rng.random() < 0.97 else "claude"
    if rng.random() < 0.03:
        value[rng.choice(["extra", "instances", "pinned", "documents"])] = rng.choice([[], {}, {"retentionDays": 1}])
    return value


def _escaped(text: str, rng: random.Random) -> str:
    """JSON text with some characters written as \\u escapes, as a hand-written file may have them."""
    out: list[str] = []
    in_string = False
    for char in text:
        if char == '"':
            in_string = not in_string if not out or out[-1] != "\\" else in_string
        if in_string and char.isalnum() and rng.random() < 0.05:
            out.append(f"\\u{ord(char):04x}")
        else:
            out.append(char)
    return "".join(out)


def _mangled(text: str, rng: random.Random) -> str:
    at = rng.randrange(len(text) + 1)
    roll = rng.random()
    if roll < 0.4:
        return text[:at] + text[at + 1 :]
    if roll < 0.7:
        return text[:at] + rng.choice(['"', ",", "}", "]", ":", "\\", " ", "\u00a0", "\ufeff", "x", "0"]) + text[at:]
    return text[:at]


def body(rng: random.Random, value: Callable[[random.Random], dict[str, object]]) -> str:
    """A policy file's text: mostly JSON of a generated value, in any of the ways a file may be written."""
    text = json.dumps(value(rng), ensure_ascii=rng.random() < 0.5, indent=rng.choice([None, None, 2, "\t"]))
    roll = rng.random()
    if roll < 0.1:
        text = _escaped(text, rng)
    elif roll < 0.18:
        text = _mangled(text, rng)
    elif roll < 0.2:
        text = "\ufeff" + text
    elif roll < 0.22:
        text = text.replace("{", '{"version": 7, ', 1)
    elif roll < 0.24:
        text = text + rng.choice(["\n", " ", "\r\n", "\u00a0", "x", "\u2028"])
    return text


FIXED_BODIES: Final = (
    "", "{", "null", "[]", '"x"', "1", "true", "{}", " ", "\ufeff{}", '{"version":1}', '{"version":2}',
    '{"version":1,"version":2}', '{"version":2,"version":1}', '{"version":1.0}', '{"version":1e0}', '{"version":2e0}',
    '{"version":-0}', '{"version":1,}', '{"version":1}//', '{"version":1} {}', '{"version":0x1}', "{'version':1}",
    '{"version":1,"knowledgeBase":{"allow":"any"},"conversations":{"allow":"local-only"}}',
    '{"version":1,"approvedInstances":["claude","claude"]}', '{"version":1,"__proto__":{"allow":"any"}}',
    '{"version":2,"instances":[{"id":"a","destination":"hosted","id":"b"}]}',
    '{"version":2,"instances":[{"id":"\\ud83d\\ude00","destination":"hosted"}]}',
    '{"version":2,"instances":[{"id":"\\ud800","destination":"hosted"}]}',
    '{"version":2,"instances":[{"id":"ok","origin":"http://127.0.0.1:11434","destination":"local"}]}',
    '{"version":2,"knowledgeBase":{"allow":"approved"},"instances":[{"id":"x","destination":"hosted"}]}',
    '{"version":1,"approvedInstances":[]}', '{"version":1,"knowledgeBase":{"allow":"approved"}}',
    '{"version":1, "conversations": {"allow": "any"}}\n', '\t{"version":1}\t', '{"version":1}\u0000',
    '{"version":"\\u0031"}', '{"vers\\u0069on":1}', '{"version":1,"approvedInstances":["\\u0063laude"]}',
    '{"version":1,"speech":{"allow":"any"}}', '{"version":1,"speech":{"allow":"approved","extra":1}}',
    '{"version":2,"speech":{"allow":"any"}}', '{"version":2,"speech":null}', '{"version":2,"speech":{}}',
    '{"version":2,"documents":{}}', '{"version":2,"documents":{"sandbox":false,"retentionDays":3}}',
    '{"version":2,"documents":{"retentionDays":1}}', '{"version":2,"documents":{"retentionDays":3650}}',
    '{"version":2,"documents":{"retentionDays":3650.0}}', '{"version":2,"documents":{"retentionDays":1e3}}',
    '{"version":2,"documents":{"retentionDays":0}}', '{"version":2,"documents":{"retentionDays":-0}}',
    '{"version":2,"documents":{"retentionDays":3651}}', '{"version":2,"documents":{"retentionDays":1.5}}',
    '{"version":2,"documents":{"retentionDays":1e400}}',
    '{"version":2,"documents":{"retentionDays":3650.0000000000000001}}',
    '{"version":2,"documents":{"sandbox":true}}', '{"version":2,"documents":{"sandbox":0}}',
    '{"version":2,"documents":{"sandbox":false,"sandbox":true}}', '{"version":2,"documents":{"__proto__":1}}',
    '{"version":2,"documents":{"retentionDays":2,"retentionDays":0}}', '{"version":2,"documents":null}',
    '{"version":2,"documents":[]}', '{"version":1,"documents":{}}',
)  # fmt: skip


def valid_administrator(rng: random.Random) -> str:
    """An administrator file zod accepts: allowances, and pins with an origin or none."""
    value: dict[str, object] = {"version": 2}
    for key in ALLOWANCE_KEYS:
        if rng.random() < 0.8:
            value[key] = {"allow": rng.choice(ALLOWANCES)}
    ids = rng.sample(["openai-main", "claude", "ollama", "groq", "x"], rng.randrange(5))
    ids += rng.sample(SPEECH_IDS, rng.randrange(len(SPEECH_IDS) + 1))
    value["instances"] = [
        {"id": one, "destination": rng.choice(["local", "hosted"]),
         **({"origin": rng.choice(SPEECH_ORIGINS.get(one, ORIGINS_VALID))} if rng.random() < 0.6 else {})}
        for one in ids
    ]  # fmt: skip
    if rng.random() < 0.3:
        value["documents"] = rng.choice([{}, {"retentionDays": rng.randrange(1, 3651)}, {"sandbox": False}])
    return json.dumps(value)


def _at_the_limits() -> list[str]:
    """Files with exactly as many instances, or approved ids, as zod allows, and one more."""
    out: list[str] = []
    for count in (200, 201):
        pins = [{"id": f"i{index}", "destination": "hosted" if index % 2 else "local"} for index in range(count)]
        out.append(json.dumps({"version": 2, "knowledgeBase": {"allow": "approved"}, "instances": pins}))
        out.append(json.dumps({"version": 1, "approvedInstances": [f"i{index}" for index in range(count)]}))
    return out


def bodies(rng: random.Random, count: int) -> list[str]:
    out = list(FIXED_BODIES) + _at_the_limits()
    while len(out) < count:
        out.append(body(rng, administrator_value if rng.random() < 0.5 else data_folder_value))
    return out


def restriction(rng: random.Random) -> object:
    """A restriction as `parseRestriction` returns one, or null or "invalid"."""
    roll = rng.random()
    if roll < 0.15:
        return None
    if roll < 0.3:
        return "invalid"
    value: dict[str, object] = {"version": 1}
    for key in ALLOWANCE_KEYS:
        if rng.random() < 0.6:
            value[key] = {"allow": rng.choice(ALLOWANCES)}
    if rng.random() < 0.6:
        value["approvedInstances"] = rng.sample(["openai-main", "claude", "ollama", "groq", "x"], rng.randrange(4))
    return value


def destination(rng: random.Random, origins: list[str]) -> dict[str, object]:
    out: dict[str, object] = {"kind": rng.choice(["local", "hosted"]), "engine": rng.choice(DISPLAY_NAMES + DRIVERS)}
    if rng.random() < 0.7:
        out["origin"] = rng.choice(origins)
    return out


def url(rng: random.Random) -> str:
    roll = rng.random()
    if roll < 0.45:
        return rng.choice(LOOPBACK_URLS)
    return rng.choice(HOSTED_URLS) if roll < 0.75 else rng.choice(LOOKALIKE_URLS)


def every_url_entry() -> list[list[object]]:
    """Each listed URL under `url` and under `baseUrl`, for a driver that sends to it, with and without a cloud model."""
    out: list[list[object]] = []
    for each in LOOPBACK_URLS + HOSTED_URLS + LOOKALIKE_URLS:
        for model in (UNDEF, "llama3", "x:cloud"):
            out.append([{"driver": "openai-compat", "config": {"url": each}}, model])
        out.append([{"driver": "openai-compat", "displayName": "n", "config": {"baseUrl": each, "url": 5}}, "m"])
    return out


def config(rng: random.Random) -> object:
    roll = rng.random()
    if roll < 0.55:
        return {"url": url(rng), **({"catalog": "ollama"} if rng.random() < 0.3 else {})}
    if roll < 0.7:
        return {"baseUrl": url(rng)}
    if roll < 0.8:
        return {"url": rng.choice([5, None, {"x": 1}, ["http://localhost/"], True]), "baseUrl": url(rng)}
    if roll < 0.85:
        return {"url": "", "baseUrl": url(rng)}
    return rng.choice([UNDEF, None, {}, [], "http://localhost/", 5, {"cli": "/usr/bin/claude"}, {"apiKey": "x"}])


def entry(rng: random.Random) -> object:
    roll = rng.random()
    if roll < 0.05:
        return rng.choice([UNDEF, None, {}, "openai-compat", 5, [], True])
    value: dict[str, object] = {}
    if rng.random() < 0.95:
        value["driver"] = rng.choice(DRIVERS) if rng.random() < 0.95 else rng.choice([5, None, ["openai-compat"]])
    if rng.random() < 0.6:
        value["displayName"] = rng.choice(DISPLAY_NAMES) if rng.random() < 0.95 else rng.choice([5, None, {}])
    cfg = config(rng)
    if cfg != UNDEF:
        value["config"] = cfg
    return value


def model(rng: random.Random) -> object:
    roll = rng.random()
    if roll < 0.3:
        return UNDEF
    if roll < 0.95:
        return rng.choice(MODELS)
    return rng.choice(ODD_MODELS)


def speech_target(rng: random.Random) -> dict[str, object]:
    """What authorizeSpeech is asked about, with the OMB_FISH_AUDIO_API in force (absent: unset)."""

    def address() -> str:
        return rng.choice(SPEECH_URLS) if rng.random() < 0.75 else url(rng)

    target: dict[str, object] = {
        "provider": rng.choice(["local", "local", "local", "fish"]), "serviceUrl": address(), "engineUrl": address(),
    }  # fmt: skip
    api = rng.choice(FISH_APIS)
    if api is not None:
        target["fishApi"] = api
    return target


def speech_policy(rng: random.Random) -> dict[str, object]:
    """A policy that reaches each way a recording's hops can come out: pins for them, approvals, flags."""
    policy: dict[str, object] = {
        "knowledgeBase": rng.choice(ALLOWANCES), "conversations": rng.choice(ALLOWANCES),
        "speech": rng.choice(ALLOWANCES), "approvedInstances": rng.sample(SPEECH_IDS, rng.randrange(4)),
    }  # fmt: skip
    if rng.random() < 0.5:
        pins = rng.sample(SPEECH_IDS, rng.choice([0, 1, 2, 3, 3, 3]))
        policy["pinned"] = [
            {"id": one, "origin": rng.choice(SPEECH_ORIGINS[one]), "destination": rng.choice(["local", "hosted"])}
            for one in pins
        ]
    if rng.random() < 0.15:
        policy[rng.choice(["unreadable", "untrusted"])] = True
    if rng.random() < 0.5:
        policy["fingerprint"] = "0123456789abcdef"
    return policy


PATHS: Final = (
    "", "/", "//", "///", "a", "a/", "/a", "/a/", "/a//b", "/a/b/", "//a", "//a/b", "./a", "../a", "/a/./b", "/a/../b",
    "/a/b/..", "/a/b/../..", "/../a", "a/../..", "..", ".", "./", "../", "/.", "/..", "a/b/c/../../..", "/a/.b/..c/",
    "/" + ASTRAL + "/x", ASTRAL + "/..", "/a/" + ARABIC + "/b", "/a/\ud800/b", "/a\u0000b/c", "/.../x", "/a/b/.../..",
)  # fmt: skip


def joins(rng: random.Random, count: int) -> list[list[str]]:
    out = [[], [""], ["", ""], ["/data", "data-protection.json"], ["/data/", "data-protection.json"]]
    out += [[path] for path in PATHS] + [[path, path] for path in PATHS] + [["/data", path] for path in PATHS]
    while len(out) < count:
        out.append([rng.choice(PATHS) for _ in range(rng.randrange(1, 4))] + ["data-protection.json"])
    return out

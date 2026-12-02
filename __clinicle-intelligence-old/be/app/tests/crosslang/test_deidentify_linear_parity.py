"""The linear-time rewrites of de-identification and redaction against the Node server's own functions
(deidentify_driver.ts), byte for byte, over text built against the rewritten patterns: every short text over an e-mail
alphabet, seeded e-mail, clinical and credential fuzz (after the generators of deidentify-linear.test.ts and
redact-linear.test.ts), and long crafted runs. test_deidentify_parity.py holds the broader corpus.
"""

from __future__ import annotations

import itertools
import json
import os
import random
import subprocess
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.core.redact import redact_secrets_in_text
from clinicle_app.dataprotection.deidentify import deidentify, mask_emails

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("deidentify_driver.ts")
EMAIL_CASES = 100_000
CLINICAL_CASES = 100_000
REDACT_CASES = 300_000

EMAIL_ALPHABET = ["a", "1", "_", ".", "%", "+", "-", "@", " ", "\U0001d400", "\ud800"]
EMAIL_PIECES = [
    "a", "Z", "\u00e9", "\u00df", "\u0639", "\u4e2d", "\u00aa", "\u02c1", "\u017f", "\u212a", "\U0001d400", "\U00010400",
    "0", "9", "\u0663", "\u06f5", "\u00b2", "\u216b", "\U0001d7d8", "_", ".", "%", "+", " ", "\t", "\n", "\u00a0",
    "\u2028", "!", "#", "/", ":", ";", "<", ">", "(", ")", "[", "]", '"', "'", "\u0301", "\u200d", "\ufeff",
    "\U0001f600", "\U000e0001", "\U0010ffff", "\ud800", "\udc00", "\udfff", "\uff20", "\ufe6b",
    "@", "@", "@", "@@", "-", "-", ".", "..", "a@b.c", "x@y", "a.b+c@d-e.f", "layla@example.test", "a@b.c@d.e", ".@.",
    "a@b.", "a@b..c", "a@-.-", "a@b.c.", "@example.com", "a@", "-@-.-", "%@1.2", "a\uff20b.cd @",
]  # fmt: skip

CLINICAL = [
    "MRN: ", "mrn", "Medical Record Number:", "File No. ", "file number = ", "File", "file", "Record", "Case",
    "Record #", "record:", "case number", "Case No.", "No", "No.", "no", "Number", "number",
    "\u0631\u0642\u0645 \u0627\u0644\u0645\u0644\u0641", "\u0627\u0644\u0631\u0642\u0645 \u0627\u0644\u0637\u0628\u064a",
    "\u0631\u0642\u0645 \u0627\u0644\u0645\u0631\u064a\u0636", "\u0631\u0642\u0645 \u0627\u0644\u0647\u0648\u064a\u0629",
    "\u0627\u0644\u0647\u0648\u064a\u0629 \u0627\u0644\u0648\u0637\u0646\u064a\u0629",
    "\u0631\u0642\u0645 \u0627\u0644\u0625\u0642\u0627\u0645\u0629",
    "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0645\u064a\u0644\u0627\u062f",
    "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u062f\u062e\u0648\u0644",
    "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u062e\u0631\u0648\u062c",
    "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0632\u064a\u0627\u0631\u0629", "\u0627\u0644\u0639\u0645\u0631",
    "\u0627\u0644\u062c\u0646\u0633", "\u0627\u0644\u062a\u0634\u062e\u064a\u0635", "\u0627\u0644\u062c\u0646\u0627\u062d",
    "\u0627\u0644\u0633\u0631\u064a\u0631", "\u0627\u0644\u0645\u0631\u064a\u0636",
    "\u0627\u0644\u0645\u0631\u064a\u0636\u0629", "\u0627\u0633\u0645 \u0627\u0644\u0645\u0631\u064a\u0636:",
    "\u0627\u0644\u0627\u0633\u0645:", "\u0645\u062d\u0645\u062f", "\u0639\u0644\u064a", "\u064a\u062c\u0628",
    "\u064a\u0639\u0627\u0646\u064a", "\u0630\u0643\u0631", "National ID ", "passport no. ", "SSN ", "DOB: ", "Born on ",
    "Born in ", "birth:", "Admitted on ", "Visit date: ", "seen on ", "Address: ", "lives at ", "P.O. Box ",
    "Building ", "Patient: ", "Patient ", "Pt. ", "Dr. ", "Nurse ", "Mrs. ", "Name: ", "first name = ", "Age: ",
    "Diagnosis: ", "Ward:", "[MRN]", "[DOB]", "[ID]", "[DATE]", "Ahmed Saleh", "Layla Haddad", "Safety", "K. Haddad",
    "\u017fam", "00482913", "A-77812", "A12345", "12-345/67", "5521873", "12345", "123456789", "1234567890123",
    "2026-03-14", "12/03/1980", "3 March 1990", "January 3, 2026", "\u0662\u0660\u0662\u0665/\u0660\u0662/\u0661\u0664",
    "1958", "45", "x9", "050-1234567", "+966 55 123 4567", "(055) 765-4321", "4500 \u2013 11000", "10-20 mg",
    "CPT 1000-2000", "SA03 8000 0000 6080 1016 7519", "GB82WEST12345698765432",
    "6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c", "[doc:v2:3]", "sk-ant-abcdefghijklmnopqrst", "password=hunter22",
    "44 Olaya St", "Street", "layla@example.test", "@", ":", ":", "=", "#", ".", ",", ";", "-", "/", "|", "\n", " ",
    " ", " ", "  ", "\t", "\u00a0", "\u2028", "\u3000", "\ufeff", "\u0085", "\u001c", "\U0001f600", "\ud800", "\r",
    "\r\n",
]  # fmt: skip
STRETCHES = [
    " ",
    "\u00a0",
    "\t",
    "\n",
    "\r",
    "a",
    "1",
    "\u0639",
    "-",
    ":",
    "\u0627\u0644\u0645\u0631\u064a\u0636 \u0639\u0644\u064a ",
]

BOUNDARIES = [
    "/", "0", "9", ":", "@", "A", "Z", "[", "`", "a", "z", "{", "_", "-", ".", "~", "+", "=", "'", '"', "\u00ab",
    "\u00bb", "|", "#", "%", " ", "\t", "\n", "\r", "\u00a0", "\u2028", "\u3000", "\ufeff", "\u0085", "\u001c",
    "\u017f", "\u212a", "\u0130", "\u00e9", "\u0639", "\u0663", "\U0001d400", "\U0001f600", "\ud800", "\udc00",
]  # fmt: skip
PIECES = [
    "eyJ", "eyJhbGciOiJIUzI1NiJ9", "abcdefgh", "ABCDEFGH", "12345678", "token", "Tokens", "secret", "SECRETS", "api_key",
    "api-key", "APIKEY", "auth_token", "auth-token", "access_key", "private-key", "password", "passwd", "authorization",
    "Authorizations", "my_", "x-", "_key", "-Key", "_KEYS", "hotkey", "keyboard", "key", "=", "= ", " : ", ":", '="',
    "='", '" ', "--token", "--password=", "--api-key ", '--secret "', "Bearer ", "bearer\t", "Authorization: Basic ",
    'Authorization="Basic ', "Basic ", "://", "http://", "https://", "ftp+x.y-z://", "user:", "pa:ss@", "@host",
    "mailto:", "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN ", " PRIVATE KEY",
    "PRIVATE KEY-----", "-----END PRIVATE KEY-----", "-----END EC PRIVATE KEY-----", "-----END ", "sk-ant-", "sk-",
    "sk_live_", "ghp_", "github_pat_", "glpat-", "xoxb-", "xapp-1-", "AKIA", "AIza", "npm_", "ntn_", "pplx-", "whsec_",
    "SG.", "bak_", "LLM|123456|", "omd_", "hf_", "gsk_", "csk-", "pypi-AgE", "xai-", "\u00abredacted 8 chars\u00bb",
]  # fmt: skip
RUNS = [
    "a", "A", "1", "-", "_", ".", "a-", "a_", "a.", "eyJ-", "eyJa", "token-", "token_", "a-key", "_key", "x://", "a:",
    "=", " ", "'", "+", "/", "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----",
]  # fmt: skip
KEYWORDS = [
    "api_key", "API-KEY", "apikey", "secret", "token", "password", "passwd", "authorization", "Authorization",
    "auth_token", "auth-token", "authtoken", "access_key", "access-key", "accesskey", "private_key", "PRIVATE-KEY",
    "privatekey", "toke", "secre", "key", "Key", "KEY",
]  # fmt: skip
KEY_SEPARATORS = ["=", ":", " = ", ": ", "\t:\t", '"=', "'=", '" : ', "=\n", " ", "", "-", "_"]
QUOTES = ["", "", '"', "'"]


def _as_node_reads(text: str) -> str:
    """Two surrogate halves side by side are one character once they cross to Node, so they are one here too."""
    return cast(str, json.loads(json.dumps(text)))


def _every_short_text() -> list[str]:
    return [
        _as_node_reads("".join(symbols))
        for length in range(6)
        for symbols in itertools.product(EMAIL_ALPHABET, repeat=length)
    ]


def _email_text(rng: random.Random) -> str:
    parts: list[str] = ["@"] if rng.random() < 0.1 else []
    for _ in range(rng.randrange(20)):
        piece = rng.choice(EMAIL_PIECES)
        parts.append(piece * rng.randrange(2, 32) if rng.random() < 0.06 else piece)
    if rng.random() < 0.1:
        parts.append("@")
    return "".join(parts)


def _clinical_text(rng: random.Random) -> str:
    parts: list[str] = []
    for _ in range(rng.randrange(16)):
        roll = rng.random()
        if roll < 0.08:
            parts.append(rng.choice(STRETCHES) * rng.randrange(2, 42))
        elif roll < 0.16:
            parts.append(_email_text(rng))
        elif roll < 0.4:
            parts.append(rng.choice(CLINICAL))
            parts += [
                rng.choice([" ", " ", "\t", "\u00a0", "\n", ":", "#", "=", "No.", "Number"])
                for _ in range(rng.randrange(5))
            ]
            parts.append(rng.choice(CLINICAL))
        else:
            parts.append(rng.choice(CLINICAL))
    return "".join(parts)


def _redact_text(rng: random.Random) -> str:
    def word(alphabet: Sequence[str], most: int) -> str:
        return "".join(rng.choice(alphabet) for _ in range(rng.randrange(most + 1)))

    name = "abZ1_--_"
    value = "aZ9.~+/=-_"

    def shape() -> str:
        kind = rng.randrange(7)
        if kind == 0:
            plural = rng.choice("sS") if rng.random() < 0.3 else ""
            return f"{word(name, 20)}{rng.choice(KEYWORDS)}{plural}{rng.choice(KEY_SEPARATORS)}{rng.choice(QUOTES)}{word(value, 14)}{rng.choice(QUOTES)}"
        if kind == 1:
            suffix = rng.choice(["key", "KEY", "Key", "keys", "KEYS"])
            return (
                f"{word(name, 12)}{rng.choice('_-')}{suffix}={rng.choice(QUOTES)}{word(value, 6)}{rng.choice(QUOTES)}"
            )
        if kind == 2:
            user = "u1%!.:@-_\u00ab"
            colon = ":" if rng.random() < 0.7 else ""
            at = "@" if rng.random() < 0.7 else ""
            return f"{word('azQ1+.-', 16)}://{word(user, 8)}{colon}{word(user, 8)}{at}"
        if kind == 3:
            return f"{word(name, 4)}eyJ{word(name, 12)}{rng.choice(['.', '.', '-', ''])}{word(name, 12)}{rng.choice(['.', '.', ''])}{word(name, 12)}{rng.choice(['-', ' ', '.', ''])}"
        if kind == 4:
            tail = rng.choice(["PRIVATE KEY-----", "PRIVATE KEY----", "KEY-----"])
            return (
                f"{rng.choice(['-----BEGIN ', '-----BEGIN RSA ', '-----END '])}{word('A P', 3)}{tail}{word(value, 6)}"
            )
        if kind == 5:
            flag = rng.choice(["--token", "--password", "--api-key", "--SECRET"])
            return f"{flag}{rng.choice(['=', ' ', '  ', chr(9)])}{rng.choice(QUOTES)}{word(value + '-', 8)}{rng.choice(QUOTES)}"
        head = rng.choice(["Authorization", "authorization", "Bearer", "bearer"])
        return f"{head}{rng.choice(['', chr(34), chr(39)])}{rng.choice([': ', '=', ' ', ':'])}{rng.choice(['', chr(34), chr(39)])}{rng.choice(['Basic ', 'basic' + chr(9), ''])}{word(value + '=', 16)}"

    parts: list[str] = []
    for _ in range(rng.randrange(14)):
        roll = rng.random()
        if roll < 0.06:
            parts.append(rng.choice(RUNS) * rng.randrange(1, 49))
        elif roll < 0.35:
            parts.append(rng.choice(BOUNDARIES))
        elif roll < 0.65:
            parts.append(rng.choice(PIECES))
        else:
            parts.append(shape())
    return "".join(parts)


def _filled(unit: str, size: int) -> str:
    return (unit * (size // len(unit) + 1))[:size]


def _long_runs() -> list[str]:
    """The shapes of the linear tests, at lengths the comparison can carry."""
    k = 1024
    spaces = _filled(" ", 8 * k)
    texts = [_filled("a", 16 * k), _filled("a", 16 * k) + "@", f"{_filled('a', 8 * k)}@{_filled('b', 8 * k)}.cd"]
    for label in (
        "\u0631\u0642\u0645 \u0627\u0644\u0645\u0644\u0641", "\u0631\u0642\u0645 \u0627\u0644\u0647\u0648\u064a\u0629",
        "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0645\u064a\u0644\u0627\u062f",
        "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u062f\u062e\u0648\u0644", "\u0627\u0644\u0639\u0645\u0631", "File",
    ):  # fmt: skip
        texts += [f"{label}{spaces}x", f"{label}{spaces}: 12345 name: Ali", f"{label} :{spaces}2026-03-14"]
    arabic = "\u0627\u0644\u0645\u0631\u064a\u0636 \u0645\u062d\u0645\u062f "
    texts += [
        f"[MRN] {_filled(arabic, 16 * k)}",
        _filled(arabic, 16 * k),
        f"{_filled(arabic, 8 * k)}\n[ID] {_filled(arabic, 8 * k)}",
    ]
    texts += [
        _filled("050-1234567 x ", 16 * k), _filled("CPT 1000-2000000 mg ", 16 * k),
        _filled("\U0001d400\U0001d400\U0001d400 range 10000 - 20000 \U0001f600 ", 8 * k),
        _filled("eyJ-", 16 * k), f"{_filled('eyJ-', 8 * k)}.{_filled('a', k)}.{_filled('b', k)}",
        _filled("a-", 16 * k) + "token: x", _filled("token-", 8 * k) + " token=abcdefgh1",
        _filled("a_", 8 * k) + 'secret="' + _filled("b", k) + "'", _filled("a-key", 8 * k) + " a-key=x",
        _filled("a-", 8 * k) + 'key="x', _filled("a.", 8 * k) + " ://b:c@", "a://" + _filled("b.", 8 * k) + ":ccc x://u:p@",
        _filled("-----BEGIN PRIVATE KEY-----", 8 * k), _filled("-----BEGIN PRIVATE KEY-----\n", k) + "-----END PRIVATE KEY-----",
        "--token" + spaces + "-x", "Bearer" + spaces + "x",
    ]  # fmt: skip
    return texts


@pytest.fixture(scope="module")
def corpus() -> dict[str, list[str]]:
    rng = random.Random(3_2026_11_26)
    longs = _long_runs()
    emails = _every_short_text() + [_as_node_reads(_email_text(rng)) for _ in range(EMAIL_CASES)]
    clinical = [_as_node_reads(_clinical_text(rng)) for _ in range(CLINICAL_CASES)] + longs
    redact = [_as_node_reads(_redact_text(rng)) for _ in range(REDACT_CASES)] + longs
    return {"emails": emails, "fuzz": clinical, "redact": redact}


@pytest.fixture(scope="module")
def node_answers(corpus: dict[str, list[str]]) -> dict[str, Any]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    request = {**corpus, "held": [], "heldCases": []}
    with tempfile.TemporaryDirectory(prefix="omb-deidentify-home-") as home:
        env = {"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(DRIVER)],
            input=json.dumps(request, ensure_ascii=True),
            capture_output=True, text=True, env=env, cwd=DRIVER.parent, timeout=600, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    return cast(dict[str, Any], json.loads(result.stdout))


def _compare(name: str, inputs: list[str], node: list[str], python: list[str]) -> None:
    wrong = [index for index, (left, right) in enumerate(zip(node, python, strict=True)) if left != right]
    lines = [f"{len(wrong)} of {len(inputs)} {name} differ"]
    for index in wrong[:5]:
        lines += [
            f"- input:  {inputs[index][:400]!r}",
            f"  node:   {node[index][:400]}",
            f"  python: {python[index][:400]}",
        ]
    assert not wrong, "\n".join(lines)


def _emails(text: str) -> str:
    found: list[None] = []
    masked = mask_emails(text, lambda: found.append(None))
    return cast(str, js_json_dumps([masked, len(found)]))


def test_emails_are_masked_alike(node_answers: dict[str, Any], corpus: dict[str, list[str]]) -> None:
    texts = corpus["emails"]
    _compare("e-mail texts", texts, node_answers["emails"], [_emails(text) for text in texts])
    assert sum(1 for out in node_answers["emails"] if json.loads(out)[1]) > EMAIL_CASES // 3


def test_clinical_text_and_long_runs_are_deidentified_alike(
    node_answers: dict[str, Any], corpus: dict[str, list[str]]
) -> None:
    texts = corpus["fuzz"]
    _compare(
        "clinical texts", texts, node_answers["fuzz"], [cast(str, js_json_dumps(deidentify(text))) for text in texts]
    )
    assert sum(1 for out in node_answers["fuzz"] if json.loads(out)["found"]) > CLINICAL_CASES // 3


def test_credential_text_and_long_runs_are_redacted_alike(
    node_answers: dict[str, Any], corpus: dict[str, list[str]]
) -> None:
    texts = corpus["redact"]
    python = [cast(str, js_json_dumps(redact_secrets_in_text(text))) for text in texts]
    _compare("credential texts", texts, node_answers["redact"], python)
    changed = sum(1 for text, out in zip(texts, node_answers["redact"], strict=True) if json.loads(out) != text)
    assert changed > REDACT_CASES // 10

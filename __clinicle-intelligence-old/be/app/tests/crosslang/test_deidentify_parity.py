"""The Python de-identification against the Node server's own (deidentify_driver.ts), byte for byte: Node's
PHI_MATRIX, KEEP_MATRIX and NOT_REMOVED, 100,000 seeded fuzz cases, and cases a held secret is registered for.

The fuzz cases put clinical labels, names in Latin and Arabic script, record numbers, dates in every format the
patterns read, phone numbers, ranges with units, emails, IBANs, secrets and protected references side by side, with
JavaScript's whitespace, Arabic-Indic digits, letters that case-fold into ASCII (U+017F, U+212A), the micro sign and
Greek mu, and characters outside the BMP, which JavaScript counts as two.
"""

from __future__ import annotations

import json
import os
import random
import subprocess
import tempfile
from pathlib import Path
from typing import Any, cast

import pytest

from clinicle_app.core.jscompat import js_json_dumps
from clinicle_app.dataprotection.deidentify import deidentify
from clinicle_app.shadow import compare

from ..contract.launcher import node_24

pytestmark = pytest.mark.crosslang

DRIVER = Path(__file__).with_name("deidentify_driver.ts")
SHADOW_DRIVER = Path(__file__).with_name("shadow_deidentify_driver.ts")
FUZZ_CASES = 100_000
HELD = ["hunter2-pass", "0551234567", "s3cr\u00e9t"]
HELD_MASK = "\u2022" * 6

LABELS = [
    "MRN", "mrn:", "MRN #", "Medical Record Number:", "medical record no.", "File No.", "file number =", "Patient ID:",
    "patient #", "Hospital No", "chart number:", "\u0631\u0642\u0645 \u0627\u0644\u0645\u0644\u0641:",
    "\u0627\u0644\u0631\u0642\u0645 \u0627\u0644\u0637\u0628\u064a", "\u0631\u0642\u0645 \u0627\u0644\u0645\u0631\u064a\u0636 =",
    "National ID", "civil id:", "Iqama No.", "emirates id #", "passport number:", "SSN", "social security number",
    "\u0631\u0642\u0645 \u0627\u0644\u0647\u0648\u064a\u0629:", "DOB:", "d.o.b.", "D.O.B", "Date of Birth:", "birthdate",
    "born on", "Born in", "birth:", "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u0645\u064a\u0644\u0627\u062f:",
    "admitted on", "Admission Date:", "discharged", "discharge date:", "Visit date:", "date of service", "seen on",
    "appointment:", "\u062a\u0627\u0631\u064a\u062e \u0627\u0644\u062f\u062e\u0648\u0644:", "Address:", "home address =",
    "residence:", "\u0627\u0644\u0639\u0646\u0648\u0627\u0646:", "lives at", "residing in", "Resident of", "home is at",
    "Patient Name:", "patient's name =", "Patient\u2019s Name:", "Name of the patient:", "full name:", "Next of kin:",
    "guardian:", "mother's name:", "Patient:", "pt:", "PT", "Pt.", "Patient", "PATIENT", "Next of kin",
    "\u0627\u0633\u0645 \u0627\u0644\u0645\u0631\u064a\u0636:", "\u0627\u0644\u0645\u0631\u064a\u0636:",
    "\u0627\u0644\u0645\u0631\u064a\u0636", "\u0627\u0644\u0645\u0631\u064a\u0636\u0629", "Dr.", "DR", "Prof", "Nurse",
    "Sister", "belongs to", "named", "for patient", "Mr.", "Mrs", "Ms.", "Miss", "Mx", "MR.", "first name:",
    "Last Name =", "family name:", "surname:", "Name:", "name =", "\u0627\u0644\u0627\u0633\u0645:", "Age:", "sex=",
    "Gender:", "diagnosis:", "Ward:", "bed:", "\u0627\u0644\u0639\u0645\u0631", "\u0627\u0644\u062c\u0646\u0633:",
    "\u0627\u0644\u062a\u0634\u062e\u064a\u0635:", "[MRN]", "[DOB]", "[ID]", "[DATE]", "P.O. Box", "PO Box",
    "\u0635.\u0628", "Building", "Bldg.", "Villa", "Flat", "Apt.", "CPT", "ICD-10", "codes", "range", "between",
    "ages", "doses", "levels:", "$", "\u20ac", "\u00a3", "Record #", "Case number", "file", "record:", "\u017fsn",
    "MR\u212a", "\u0130D", "Patient \u017fafety",
]  # fmt: skip
VALUES = [
    "Ahmed Al-Harbi", "Sara Nasser", "O'Neil", "Jos\u00e9 \u00c1lvarez", "\u00c9MILE ZOLA", "Zo\u00eb", "McDonald",
    "Omar bin Laden", "van Dijk", "de Souza", "Mona", "K. Haddad", "\u017fam", "\u212aelvin", "\u0130stanbul",
    "Safety", "Education", "Record", "Transport", "\u0623\u062d\u0645\u062f \u0627\u0644\u062d\u0631\u0628\u064a",
    "\u0639\u0628\u062f\u0627\u0644\u0644\u0647", "\u064a\u062c\u0628", "\u064a\u0639\u0627\u0646\u064a",
    "\u062e\u0627\u0644\u062f", "A12345", "00482913", "77812", "12-345/67", "ab-12", "AB/1234", "x9", "5521873",
    "2026-03-14", "2026/3/4", "12/04/2026", "14.3.26", "3 Jan 2026", "January 3, 2026", "Sept. 5 2026",
    "sep 5, 2026", "\u017fep 5 2026", "\u0662\u0660\u0662\u0665/\u0660\u0662/\u0661\u0664", "1980-03-12", "1958",
    "31/12/1999", "2026.12.01", "055-7654321", "+966 55 123 4567", "(055) 765-4321", "(+966)551234567", "123456789",
    "1234567890123", "12345678", "4500 \u2013 11000", "10-20", "1.5-2.5", "2-3", "18 - 25", "100-200", "12-1234567",
    "a.b@x.com", "\u00fc@ex.de", "x@y", "ops@clinic.example.sa", "SA03 8000 0000 6080 1016 7519",
    "GB82WEST12345698765432", "DE89 3704 0044 0532 0130 00", "6f1c2b3a-1d2e-4f5a-8b9c-0d1e2f3a4b5c",
    "[doc:v2:3]", "[KB-1#v12:4]", "sk-ant-abcdefghijklmnopqrst", "Bearer abcdefghijklmnop", "password=hunter22",
    "hunter2-pass", "0551234567", "s3cr\u00e9t", "44 Olaya St, Riyadh", "9 Tahlia Road", "12, Prince Sultan Street",
    "22410", "Riyadh", "\U0001f600", "\U0001d538bc", "\u00e9", "",
]  # fmt: skip
UNITS = [
    "mg", "MG", "mcg", "\u00b5g", "\u03bcg", "\u039cG", "\u00b5mol", "kg", "ml", "mmHg", "bpm", "\u00b0C", "\u00b0f",
    "%", "/", "x10^9", "\u00d7 10", "days", "Weeks", "years", "units", "patients", "beds", "USD", "SAR", "cells",
    "steps", "per", "kcal", "-", "",
]  # fmt: skip
SEPARATORS = [
    " ", "  ", "\t", "\u00a0", "\u2028", "\n", ", ", "; ", ": ", " | ", ". ", " - ", "", "\u3000", "\ufeff", "\r\n",
]  # fmt: skip
PUNCTUATION = ["", ".", ",", ";", ")", "(", "#", ":", "-", "/", "!", "?", "\u060c", "\u061f"]


def _fragment(rng: random.Random) -> str:
    roll = rng.random()
    if roll < 0.35:
        return rng.choice(LABELS) + rng.choice(SEPARATORS[:6]) + rng.choice(VALUES)
    if roll < 0.55:
        return rng.choice(VALUES)
    if roll < 0.7:
        return rng.choice(VALUES) + rng.choice(["", " ", "\u00a0"]) + rng.choice(UNITS)
    if roll < 0.8:
        return rng.choice(LABELS)
    if roll < 0.9:
        return f"{rng.randrange(0, 10 ** rng.randrange(1, 14))}"
    return "".join(rng.choice("aZ09 -./()+:\u2013\u0661\u017f\u212a\u00b5") for _ in range(rng.randrange(1, 12)))


def _case(rng: random.Random) -> str:
    parts = [_fragment(rng) + rng.choice(PUNCTUATION) for _ in range(rng.randrange(1, 9))]
    text = "".join(part + rng.choice(SEPARATORS) for part in parts).strip(" ")
    shape = rng.random()
    if shape < 0.05:
        text = text.upper()
    elif shape < 0.1:
        text = text.lower()
    elif shape < 0.13:
        text = text.title()
    return text


def _fuzz() -> list[str]:
    rng = random.Random(3_2026_11_24)
    return [_case(rng) for _ in range(FUZZ_CASES)]


def _held_cases() -> list[str]:
    rng = random.Random(7)
    cases = [f"{label} {secret}" for label in ("password:", "MRN", "call", "") for secret in HELD]
    cases += [_case(rng) + " " + rng.choice(HELD) for _ in range(2_000)]
    return cases


def _held(text: str) -> str:
    for secret in HELD:
        text = text.replace(secret, HELD_MASK)
    return text


@pytest.fixture(scope="module")
def corpus() -> dict[str, list[str]]:
    return {"fuzz": _fuzz(), "heldCases": _held_cases()}


@pytest.fixture(scope="module")
def node_answers(corpus: dict[str, list[str]]) -> dict[str, Any]:
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    request = {"fuzz": corpus["fuzz"], "held": HELD, "heldCases": corpus["heldCases"]}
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
        lines += [f"- input:  {inputs[index]!r}", f"  node:   {node[index]}", f"  python: {python[index]}"]
    assert not wrong, "\n".join(lines)


def test_nodes_own_matrices_are_deidentified_alike(node_answers: dict[str, Any]) -> None:
    texts = [cast(str, row["text"]) for row in node_answers["matrix"]]
    _compare("matrix texts", texts, [row["out"] for row in node_answers["matrix"]], [
        cast(str, js_json_dumps(deidentify(text))) for text in texts
    ])  # fmt: skip
    assert len(texts) >= 40


def test_a_hundred_thousand_fuzz_cases_are_deidentified_alike(
    node_answers: dict[str, Any], corpus: dict[str, list[str]]
) -> None:
    python = [cast(str, js_json_dumps(deidentify(text))) for text in corpus["fuzz"]]
    _compare("fuzz cases", corpus["fuzz"], node_answers["fuzz"], python)
    changed = sum(
        1 for text, out in zip(corpus["fuzz"], node_answers["fuzz"], strict=True) if json.loads(out)["text"] != text
    )
    kinds = {kind for out in node_answers["fuzz"] for kind in json.loads(out)["found"]}
    assert changed > FUZZ_CASES // 2, "most fuzz cases hold an identifier"
    assert kinds >= {"secret", "email", "name", "mrn", "dob", "date", "address", "id", "iban", "phone"}, kinds


def test_held_secrets_are_scrubbed_first_alike(node_answers: dict[str, Any], corpus: dict[str, list[str]]) -> None:
    python = [cast(str, js_json_dumps(deidentify(text, _held))) for text in corpus["heldCases"]]
    _compare("held-secret cases", corpus["heldCases"], node_answers["held"], python)


def test_a_comparison_is_scrubbed_as_nodes_redaction_scrubs_it() -> None:
    """A held value that cuts a key shape short: the copy the shadow sends must still compare as a match."""
    node, reason = node_24()
    if node is None:
        pytest.skip(reason)
    value = "Harbour-pass-4711"
    texts = [
        f"The login token: {value}. Keep it.",
        f"send Authorization: Bearer {value}/x now",
        f"db postgres://u:{value}x@db.test/x",
        f"api_key={value}",
        f"token=abcdefgh1234 and {value}",
        "token=abcdefgh1234 and nothing held",
    ]
    with tempfile.TemporaryDirectory(prefix="omb-shadow-deid-", dir="/tmp") as home:
        result = subprocess.run(
            [node, "--experimental-strip-types", "--no-warnings", str(SHADOW_DRIVER)],
            input=json.dumps({"held": [value], "texts": texts}), capture_output=True, text=True,
            env={"HOME": home, "OMB_DATA_DIR": home, "PATH": str(Path(node).parent)}, cwd=SHADOW_DRIVER.parent,
            timeout=120, check=False,
        )  # fmt: skip
    assert result.returncode == 0, result.stderr[-3000:]
    sent = cast(list[dict[str, Any]], json.loads(result.stdout))
    assert len(sent) == len(texts)
    assert value not in result.stdout
    differs = [compare("deidentify", one["text"], one["heldChanged"], one["output"]) for one in sent]
    assert differs == [[]] * len(texts)

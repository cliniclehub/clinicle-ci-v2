"""The part of analytics/profiling.ts the registry takes: how a column may be profiled (`strategyFor`), so that
personal data never becomes an approved column through a definition, and `looksLikeTenant`. Profiling itself is not
ported."""

from __future__ import annotations

from typing import Final

from ...core.jscase import to_lower
from ...core.jscompat import js_len
from ...core.jsregex import js_regex
from ..values import Json, nullish, prop, same
from .ambiguity import name_tokens


def _words(text: str) -> frozenset[str]:
    return frozenset(text.split())


_NUMERIC: Final = _words("int bigint smallint tinyint decimal numeric float real money smallmoney")
_TEMPORAL: Final = _words("date datetime datetime2 smalldatetime datetimeoffset time")
_CHARACTER: Final = _words("char varchar nchar nvarchar")
# Never sampled, whatever else the name says.
_SECRET: Final = _words("password passwd pwd token secret apikey salt otp pin")
_CONTACT: Final = _words(
    "email mail phone mobile msisdn fax telephone tel address street postcode zip postal username login"
)
_PERSONAL_ID: Final = _words("ssn passport iban mrn nhs nid national card cardnumber license licence")
_BIRTH: Final = _words("birth dob birthdate birthday")
_PAY: Final = _words("salary wage wages payroll")
# Health data: a diagnosis or a clinical note is never sampled, even as a short code.
_CLINICAL: Final = (
    "diagnos", "icd", "complaint", "symptom", "prescri", "medication", "allerg", "treatment", "clinical", "disease",
    "illness", "medical",
)  # fmt: skip
_PERSON: Final = _words(
    "patient doctor physician provider staff nurse employee customer client member user person recipient sender "
    "guardian consultant surgeon dentist therapist practitioner clinician pharmacist contact author assignee owner "
    "manager worker caregiver visitor attendee"
)
_NAME: Final = _words(
    "name fullname firstname lastname surname forename givenname familyname middlename nickname initials"
)
# Organisations and things: their names are business dimensions and are sampled.
_THING: Final = _words(
    "clinic department dept branch specialty speciality city country region area district governorate site location "
    "facility hospital ward unit service product company organisation organization org payer insurer insurance plan "
    "category type status file table column brand vendor supplier team group role program programme project course "
    "item test procedure drug room center centre practice network channel campaign source segment tier level class "
    "kind visit appointment invoice"
)
# Attributes of a person that are not the person: grouped, not named.
_ATTRIBUTE: Final = _words(
    "gender sex age role title count total band language type status category city country region group"
)
_ID: Final = _words("id key guid uuid code number no num nr ref reference identifier")
_NOT_ID: Final = _words(
    "paid unpaid prepaid valid invalid void fluid rapid covid liquid acid avoid humid android squid solid vivid lucid "
    "hybrid pyramid orchid"
)
_TEXT: Final = _words("text body message note comment content description subject remark summary details narrative "
                      "feedback")  # fmt: skip
_TENANT: Final = _words("tenant workspace")
_EMAIL_PREFIX: Final = js_regex(r"^e_?mail", "u")
_WHOLE_NAME: Final = js_regex(r"^(?:full|first|last|given|family|middle|display|nick)?name$", "u")
_ENDS_ID: Final = js_regex(r"^[a-z]+id$", "iu")


def _singular(word: str) -> str:
    return word[:-1] if js_len(word) > 3 and word.endswith("s") and not word.endswith("ss") else word


def _hits(tokens: list[str], words: frozenset[str]) -> bool:
    return any(token in words or _singular(token) in words for token in tokens)


def looks_like_tenant(name: str) -> bool:
    """A name that looks like a tenant fence: profiling must not read across it unfenced."""
    return _hits(name_tokens(name), _TENANT)


def _only(strategy: str, reason: str) -> dict[str, str]:
    return {"strategy": strategy, "reason": reason}


def strategy_for(column: Json, classification: str | None = None, object_name: str | None = None) -> dict[str, str]:
    """`strategyFor`: personal data, clinical details and free text never yield values; a person's classification
    wins. `object_name` tells a bare `name` of an organisation from one of a person."""
    kind = to_lower(column["type"])
    if classification in ("confidential", "restricted"):
        return _only("schema_only", f"classified {classification}")
    if not classification:
        tokens = name_tokens(column["name"])
        joined = "".join(tokens)
        if _hits(tokens, _SECRET):
            return _only("schema_only", "the name suggests a secret")
        if (_hits(tokens, _CONTACT) or joined == "email"
                or _EMAIL_PREFIX.search(to_lower(column["name"]))):  # fmt: skip
            return _only("schema_only", "the name suggests a person's contact details")
        if _hits(tokens, _PERSONAL_ID):
            return _only("schema_only", "the name suggests a personal or government identifier")
        if _hits(tokens, _BIRTH):
            return _only("schema_only", "the name suggests a date of birth")
        if _hits(tokens, _PAY):
            return _only("schema_only", "the name suggests a person's pay")
        if any(token.startswith(prefix) for token in tokens for prefix in _CLINICAL):
            return _only("schema_only", "clinical details (health data): never sampled")
        person, thing = _hits(tokens, _PERSON), _hits(tokens, _THING)
        named = _hits(tokens, _NAME) or _WHOLE_NAME.search(joined) is not None
        if person and not thing:
            if _hits(tokens, _ID) or kind == "uniqueidentifier":
                return _only("schema_only", "an identifier of a person")
            if named or (kind in _CHARACTER and not _hits(tokens, _ATTRIBUTE)):
                return _only("schema_only", "a person's name")
        if named and not person and not thing:
            organisational = bool(object_name) and _hits(name_tokens(str(object_name).split(".")[-1]), _THING)
            if not organisational:
                return _only("schema_only", "a name that may be a person's")
    if kind == "bit":
        return _only("categorical", "a yes/no flag")
    tokens = name_tokens(column["name"])
    last = tokens[-1] if tokens else ""
    # Only types SQL Server can count and measure.
    countable = kind in _NUMERIC or kind in _CHARACTER or kind == "uniqueidentifier"
    if countable and (
        kind == "uniqueidentifier"
        or last in _ID
        or (_ENDS_ID.search(column["name"]) and to_lower(column["name"]) not in _NOT_ID)
    ):
        return _only("identifier", "an identifier: format and uniqueness only")
    if kind in _TEMPORAL:
        return _only("temporal", "a date or time")
    if kind in _NUMERIC:
        return _only("numeric", "a number")
    if kind in _CHARACTER:
        length = prop(column, "maxLength")
        if same(length, -1) or nullish(length, 0) > 100 or _hits(tokens[-1:], _TEXT):
            return _only("free_text", "free text: structure only")
        return _only("categorical", "a short text code")
    return _only("schema_only", f"type {kind} is not profiled")

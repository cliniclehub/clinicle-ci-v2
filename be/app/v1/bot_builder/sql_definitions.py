"""SQL mapping definitions, catalog inference and semantic (meaning) definitions.

Pure logic shared by the typed Bot Builder engines. Port of the mapping/metric schemas in
old ``agent-platform/schemas.ts`` plus the heuristics of ``analytics/catalog.ts``.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Dict, List, Literal, Optional

from pydantic import ConfigDict, Field, field_validator, model_validator

from app.common.base_schema import CamelModel

CLASSIFICATIONS = ("internal", "confidential", "restricted")
COLUMN_ROLES = ("dimension", "measure", "time", "identifier", "text")
CONNECTOR_TIERS = ("general", "finance", "restricted")
METRIC_AGGREGATIONS = ("count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count")
FILTER_OPS = ("eq", "neq", "in", "gt", "gte", "lt", "lte", "is_null", "not_null")
SEMANTIC_KINDS = ("metric", "entity", "term", "value")

_SEMANTIC_ID = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
_NO_VALUE_OPS = {"is_null", "not_null"}
_COMPARE_OPS = {"gt", "gte", "lt", "lte"}
_NUMBER = re.compile(r"^-?\d+(?:\.\d+)?$")


class _Strict(CamelModel):
    model_config = ConfigDict(extra="forbid")


def _dedupe(values: List[str]) -> List[str]:
    return list(dict.fromkeys(values))


#---------------------------------
# Mapping definition
#---------------------------------
class MappedColumn(_Strict):
    name: str = Field(..., min_length=1, max_length=256)
    description: str = Field("", max_length=500)
    type: Optional[str] = Field(None, max_length=64)
    role: Optional[Literal["dimension", "measure", "time", "identifier", "text"]] = None
    classification: Optional[Literal["internal", "confidential", "restricted"]] = None
    synonyms: List[str] = Field(default_factory=list, max_length=30)


class RowFilter(_Strict):
    column: str = Field(..., min_length=1, max_length=256)
    source: Literal["workspace", "person_email", "department", "clinic_role"]
    values: Dict[str, List[str]] = Field(default_factory=dict)
    all_rows: List[str] = Field(default_factory=list, max_length=200)

    @model_validator(mode="after")
    def _check_values(self) -> "RowFilter":
        if self.source in ("department", "clinic_role"):
            if not self.values:
                raise ValueError("Map each department or role to at least one database value.")
            distinct = {v for items in self.values.values() for v in items}
            if len(self.values) > 200 or len(distinct) > 50:
                raise ValueError("At most 200 keys and 50 distinct values per row filter.")
            if any(not items for items in self.values.values()):
                raise ValueError("Every key needs at least one database value.")
        elif self.values or self.all_rows:
            raise ValueError("Values apply to department and clinic_role filters only.")
        return self


class MappedObject(_Strict):
    name: str = Field(..., min_length=1, max_length=256)
    description: str = Field("", max_length=1000)
    columns: List[MappedColumn] = Field(..., min_length=1, max_length=300)
    row_filter: Optional[RowFilter] = None
    grain: Optional[str] = Field(None, max_length=200)

    @field_validator("name")
    @classmethod
    def _schema_object(cls, value: str) -> str:
        if len(value.split(".")) > 2:
            raise ValueError("Use schema.object names.")
        return value


class MappedEntity(_Strict):
    name: str = Field(..., min_length=1, max_length=100)
    object: str = Field(..., min_length=1, max_length=256)
    key: str = Field(..., min_length=1, max_length=256)
    description: str = Field("", max_length=500)


class MappedRelationship(_Strict):
    from_: str = Field(..., alias="from", min_length=1, max_length=256)
    to: str = Field(..., min_length=1, max_length=256)
    on: str = Field(..., min_length=1, max_length=500)
    description: str = Field("", max_length=500)

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class MappedDefinition(_Strict):
    term: str = Field(..., min_length=1, max_length=100)
    meaning: str = Field(..., min_length=1, max_length=1000)


class MappedTemplate(_Strict):
    id: str = Field(..., pattern=r"^[\w-]{1,60}$")
    title: str = Field(..., min_length=1, max_length=200)
    sql: str = Field(..., min_length=1, max_length=10_000)
    parameters: List[str] = Field(default_factory=list, max_length=20)

    @field_validator("parameters")
    @classmethod
    def _params(cls, value: List[str]) -> List[str]:
        for item in value:
            if not re.match(r"^[A-Za-z_][A-Za-z0-9_]{0,40}$", item):
                raise ValueError("Invalid parameter name.")
        return value


class MappingDefinition(_Strict):
    domain: str = Field("", max_length=100)
    objects: List[MappedObject] = Field(..., min_length=1, max_length=100)
    entities: List[MappedEntity] = Field(default_factory=list, max_length=100)
    relationships: List[MappedRelationship] = Field(default_factory=list, max_length=100)
    definitions: List[MappedDefinition] = Field(default_factory=list, max_length=200)
    templates: List[MappedTemplate] = Field(default_factory=list, max_length=50)

    @model_validator(mode="after")
    def _unique_objects(self) -> "MappingDefinition":
        seen = set()
        for obj in self.objects:
            key = obj.name.lower()
            if key in seen:
                raise ValueError(f"Object {obj.name} is listed twice.")
            seen.add(key)
            names = [c.name.lower() for c in obj.columns]
            if len(set(names)) != len(names):
                raise ValueError(f"Object {obj.name} lists a column twice.")
            if obj.row_filter and obj.row_filter.column.lower() not in names:
                raise ValueError(f"Row filter column {obj.row_filter.column} is not a column of {obj.name}.")
        return self


def parse_mapping_definition(raw: Dict[str, Any]) -> MappingDefinition:
    return MappingDefinition.model_validate(raw)


def definition_to_dict(definition: MappingDefinition) -> Dict[str, Any]:
    return definition.model_dump(by_alias=True, mode="json", exclude_none=True)


def schema_hash(definition: Dict[str, Any]) -> str:
    """Hash of what the mapping set exposes: object and column names (not descriptions)."""
    shape = sorted(
        (obj["name"].lower(), sorted(col["name"].lower() for col in obj.get("columns", [])))
        for obj in definition.get("objects", [])
    )
    return hashlib.sha256(json.dumps(shape, separators=(",", ":")).encode("utf-8")).hexdigest()


def mapping_object_names(definition: Dict[str, Any]) -> List[str]:
    return [obj["name"] for obj in definition.get("objects", [])]


def mapping_issues(definition: MappingDefinition, connector_tier: str) -> List[Dict[str, str]]:
    """Warnings and errors checked again at approval time."""
    issues: List[Dict[str, str]] = []
    for obj in definition.objects:
        if connector_tier != "general" and obj.row_filter is None:
            issues.append(
                {
                    "level": "warning",
                    "path": f"objects.{obj.name}.rowFilter",
                    "message": f"{obj.name} is on a {connector_tier} connection without a row filter.",
                }
            )
        if not any(col.role == "measure" or col.role == "dimension" for col in obj.columns):
            issues.append(
                {
                    "level": "warning",
                    "path": f"objects.{obj.name}.columns",
                    "message": f"{obj.name} has no dimension or measure column to analyse.",
                }
            )
    return issues


#---------------------------------
# Catalog inference (profiles a pasted/introspected schema; no live connection needed)
#---------------------------------
_RESTRICTED_HINTS = ("ssn", "social", "password", "passwd", "secret", "token", "salary", "diagnosis")
_CONFIDENTIAL_HINTS = ("email", "phone", "mobile", "address", "dob", "birth", "firstname", "lastname", "patientname")
_TIME_TYPES = ("date", "time", "datetime", "datetime2", "smalldatetime", "timestamp", "timestamptz")
_NUMERIC_TYPES = ("int", "bigint", "smallint", "tinyint", "decimal", "numeric", "float", "real", "money", "smallmoney")


def snapshot_fingerprint(objects: List[Dict[str, Any]]) -> str:
    shape = sorted(
        (str(o.get("name", "")).lower(), sorted((str(c.get("name", "")).lower(), str(c.get("type", "")).lower()) for c in o.get("columns", [])))
        for o in objects
    )
    return hashlib.sha256(json.dumps(shape, separators=(",", ":")).encode("utf-8")).hexdigest()


def infer_column(name: str, sql_type: Optional[str]) -> Dict[str, Any]:
    lowered = name.lower()
    base_type = (sql_type or "").lower().split("(")[0].strip()
    if lowered == "id" or lowered.endswith("id") or lowered.endswith("_key") or lowered.endswith("guid"):
        role = "identifier"
    elif base_type in _TIME_TYPES or lowered.endswith(("date", "time", "_at", "timestamp")):
        role = "time"
    elif base_type in _NUMERIC_TYPES:
        role = "measure"
    elif base_type in ("text", "ntext") or any(x in base_type for x in ("varchar(max)", "max")):
        role = "text"
    else:
        role = "dimension"
    if any(hint in lowered for hint in _RESTRICTED_HINTS):
        classification = "restricted"
    elif any(hint in lowered for hint in _CONFIDENTIAL_HINTS):
        classification = "confidential"
    else:
        classification = "internal"
    column: Dict[str, Any] = {"name": name, "description": "", "role": role, "classification": classification}
    if sql_type:
        column["type"] = sql_type[:64]
    return column


def propose_object(obj: Dict[str, Any]) -> Dict[str, Any]:
    """One catalog proposal payload (a mapped object draft) from a snapshot object."""
    columns = [infer_column(str(c.get("name", "")), c.get("type")) for c in obj.get("columns", []) if c.get("name")]
    payload: Dict[str, Any] = {"name": obj["name"], "description": str(obj.get("description", "")), "columns": columns}
    return payload


def proposal_provenance(connector_id: str, snapshot_id: str) -> Dict[str, Any]:
    return {"strategy": "name-and-type-heuristics", "connectorId": connector_id, "snapshotId": snapshot_id}


#---------------------------------
# Semantic definitions
#---------------------------------
class MetricFilter(_Strict):
    column: str = Field(..., min_length=1, max_length=256)
    op: Literal["eq", "neq", "in", "gt", "gte", "lt", "lte", "is_null", "not_null"]
    values: List[str] = Field(default_factory=list, max_length=50)

    @model_validator(mode="after")
    def _values(self) -> "MetricFilter":
        if self.op in _NO_VALUE_OPS:
            if self.values:
                raise ValueError("This condition takes no value.")
        elif not self.values:
            raise ValueError("Give at least one value.")
        if self.op in _COMPARE_OPS and (len(self.values) != 1 or not _NUMBER.match(self.values[0])):
            raise ValueError("A comparison takes one number.")
        return self


class TransitionRule(_Strict):
    entity: str = Field(..., min_length=1, max_length=256)
    state: str = Field(..., min_length=1, max_length=256)
    from_: List[str] = Field(..., alias="from", min_length=1, max_length=20)
    to: List[str] = Field(..., min_length=1, max_length=20)
    order_by: str = Field(..., min_length=1, max_length=256)
    lookback_days: int = Field(30, ge=0, le=3660)
    within_seconds: Optional[int] = Field(None, ge=1, le=366 * 86_400)

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    @model_validator(mode="after")
    def _distinct_states(self) -> "TransitionRule":
        if set(self.from_) & set(self.to):
            raise ValueError("A state cannot be both before and after the transition.")
        return self


class MetricDefinition(_Strict):
    object: str = Field(..., min_length=1, max_length=256)
    aggregation: Literal["count", "count_distinct", "sum", "avg", "min", "max", "ratio", "transition_count"]
    column: Optional[str] = Field(None, max_length=256)
    filters: List[MetricFilter] = Field(default_factory=list, max_length=10)
    numerator: Optional[str] = None
    denominator: Optional[str] = None
    synonyms: List[str] = Field(default_factory=list, max_length=30)
    transition: Optional[TransitionRule] = None
    unit: Optional[str] = Field(None, max_length=40)
    null_handling: Optional[Literal["ignore", "zero"]] = None

    @model_validator(mode="after")
    def _shape(self) -> "MetricDefinition":
        agg = self.aggregation
        if agg in ("count_distinct", "sum", "avg", "min", "max") and not self.column:
            raise ValueError(f"{agg} needs a column.")
        if agg == "ratio":
            if not self.numerator or not self.denominator:
                raise ValueError("A ratio needs a numerator and a denominator metric.")
            for ref in (self.numerator, self.denominator):
                if not _SEMANTIC_ID.match(ref):
                    raise ValueError("Metric references use lowercase letters, digits and underscores.")
        if agg == "transition_count" and not self.transition:
            raise ValueError("A transition count needs a transition rule.")
        if agg != "transition_count" and self.transition:
            raise ValueError("Only a transition count takes a transition rule.")
        return self


class EntityDefinition(_Strict):
    object: str = Field(..., min_length=1, max_length=256)
    key: str = Field(..., min_length=1, max_length=256)


class TermDefinition(_Strict):
    meaning: str = Field(..., min_length=1, max_length=1000)
    synonyms: List[str] = Field(default_factory=list, max_length=30)


class ValueAlias(_Strict):
    object: str = Field(..., min_length=1, max_length=256)
    column: str = Field(..., min_length=1, max_length=256)
    canonical: str = Field(..., max_length=200)
    aliases: List[str] = Field(default_factory=list, max_length=30)


_KIND_MODELS = {
    "metric": MetricDefinition,
    "entity": EntityDefinition,
    "term": TermDefinition,
    "value": ValueAlias,
}


def validate_semantic_key(key: str) -> str:
    if not _SEMANTIC_ID.match(key):
        raise ValueError("Use lowercase letters, digits and underscores (start with a letter).")
    return key


def parse_semantic_definition(kind: str, raw: Dict[str, Any]) -> Dict[str, Any]:
    model = _KIND_MODELS[kind]
    return model.model_validate(raw).model_dump(by_alias=True, mode="json", exclude_none=True)

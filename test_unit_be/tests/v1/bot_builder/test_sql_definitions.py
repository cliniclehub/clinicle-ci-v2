"""Mapping definitions, catalog inference and semantic definitions (pure logic)."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.v1.bot_builder.sql_definitions import (
    infer_column,
    mapping_issues,
    parse_mapping_definition,
    parse_semantic_definition,
    propose_object,
    schema_hash,
    snapshot_fingerprint,
    validate_semantic_key,
    definition_to_dict,
)


def _definition(**overrides):
    base = {
        "objects": [
            {
                "name": "dbo.Visits",
                "columns": [
                    {"name": "VisitId", "role": "identifier"},
                    {"name": "Department", "role": "dimension"},
                    {"name": "Cost", "role": "measure", "classification": "confidential"},
                ],
            }
        ]
    }
    base.update(overrides)
    return base


def test_mapping_definition_parses_and_serialises_camel_case():
    parsed = parse_mapping_definition(
        _definition(
            relationships=[{"from": "dbo.Visits", "to": "dbo.Patients", "on": "a=b"}],
        )
    )
    data = definition_to_dict(parsed)
    assert data["relationships"][0]["from"] == "dbo.Visits"
    assert data["objects"][0]["columns"][0]["name"] == "VisitId"


def test_mapping_definition_rejects_duplicates_and_bad_filters():
    with pytest.raises(ValidationError):
        parse_mapping_definition({"objects": []})
    dup = _definition()
    dup["objects"].append(dup["objects"][0])
    with pytest.raises(ValidationError):
        parse_mapping_definition(dup)
    bad_filter = _definition()
    bad_filter["objects"][0]["rowFilter"] = {"column": "Nope", "source": "workspace"}
    with pytest.raises(ValidationError):
        parse_mapping_definition(bad_filter)
    dept = _definition()
    dept["objects"][0]["rowFilter"] = {"column": "Department", "source": "department", "values": {}}
    with pytest.raises(ValidationError):
        parse_mapping_definition(dept)
    ok = _definition()
    ok["objects"][0]["rowFilter"] = {"column": "Department", "source": "department", "values": {"ER": ["ER", "Emergency"]}, "allRows": ["Admin"]}
    assert parse_mapping_definition(ok).objects[0].row_filter.source == "department"
    with pytest.raises(ValidationError):
        parse_mapping_definition(_definition(unknown=1))


def test_mapping_schema_name_limit():
    bad = _definition()
    bad["objects"][0]["name"] = "a.b.c"
    with pytest.raises(ValidationError):
        parse_mapping_definition(bad)


def test_schema_hash_ignores_descriptions_and_case():
    a = definition_to_dict(parse_mapping_definition(_definition()))
    b = definition_to_dict(parse_mapping_definition(_definition()))
    b["objects"][0]["description"] = "changed"
    b["objects"][0]["columns"][0]["name"] = "VISITID"
    assert schema_hash(a) == schema_hash(b)
    b["objects"][0]["columns"].append({"name": "Extra"})
    assert schema_hash(a) != schema_hash(b)


def test_mapping_issues_warn_on_locked_tier_without_row_filter():
    definition = parse_mapping_definition(_definition())
    assert mapping_issues(definition, "general") == []
    issues = mapping_issues(definition, "finance")
    assert any("without a row filter" in i["message"] for i in issues)


def test_infer_column_roles_and_classification():
    assert infer_column("PatientId", "int")["role"] == "identifier"
    assert infer_column("CreatedAt", "datetime2")["role"] == "time"
    assert infer_column("Amount", "decimal(10,2)")["role"] == "measure"
    assert infer_column("Status", "nvarchar(50)")["role"] == "dimension"
    assert infer_column("Notes", "text")["role"] == "text"
    assert infer_column("SSN", "varchar(11)")["classification"] == "restricted"
    assert infer_column("Email", "varchar(100)")["classification"] == "confidential"
    assert infer_column("Department", "varchar(100)")["classification"] == "internal"


def test_propose_object_and_fingerprint():
    objects = [{"name": "dbo.Visits", "columns": [{"name": "VisitId", "type": "int"}, {"name": "Cost", "type": "money"}]}]
    payload = propose_object(objects[0])
    assert [c["role"] for c in payload["columns"]] == ["identifier", "measure"]
    assert parse_mapping_definition({"objects": [payload]})  # proposals are valid mapped objects
    assert snapshot_fingerprint(objects) == snapshot_fingerprint([{"name": "DBO.VISITS", "columns": [{"name": "cost", "type": "MONEY"}, {"name": "visitid", "type": "INT"}]}])
    objects[0]["columns"].append({"name": "New", "type": "int"})
    assert snapshot_fingerprint(objects) != snapshot_fingerprint(objects[:0])


def test_semantic_key_and_metrics():
    assert validate_semantic_key("total_visits") == "total_visits"
    with pytest.raises(ValueError):
        validate_semantic_key("Total Visits")
    ok = parse_semantic_definition("metric", {"object": "dbo.Visits", "aggregation": "count"})
    assert ok["aggregation"] == "count"
    with pytest.raises(ValidationError):
        parse_semantic_definition("metric", {"object": "dbo.Visits", "aggregation": "sum"})
    with pytest.raises(ValidationError):
        parse_semantic_definition("metric", {"object": "dbo.Visits", "aggregation": "ratio", "numerator": "a"})
    with pytest.raises(ValidationError):
        parse_semantic_definition("metric", {"object": "o", "aggregation": "count", "filters": [{"column": "c", "op": "gt", "values": ["x"]}]})
    with pytest.raises(ValidationError):
        parse_semantic_definition("metric", {"object": "o", "aggregation": "count", "filters": [{"column": "c", "op": "is_null", "values": ["x"]}]})


def test_transition_metric_rules():
    transition = {"entity": "LatchID", "state": "State", "from": ["0"], "to": ["1"], "orderBy": "EventTime"}
    ok = parse_semantic_definition("metric", {"object": "dbo.L", "aggregation": "transition_count", "transition": transition})
    assert ok["transition"]["from"] == ["0"]
    with pytest.raises(ValidationError):
        parse_semantic_definition("metric", {"object": "dbo.L", "aggregation": "transition_count"})
    with pytest.raises(ValidationError):
        parse_semantic_definition("metric", {"object": "dbo.L", "aggregation": "count", "transition": transition})
    with pytest.raises(ValidationError):
        parse_semantic_definition("metric", {"object": "dbo.L", "aggregation": "transition_count", "transition": {**transition, "to": ["0"]}})


def test_other_semantic_kinds():
    assert parse_semantic_definition("entity", {"object": "dbo.Patients", "key": "PatientId"})["key"] == "PatientId"
    assert parse_semantic_definition("term", {"meaning": "A scheduled visit"})["synonyms"] == []
    assert parse_semantic_definition("value", {"object": "o", "column": "c", "canonical": "ER", "aliases": ["emergency"]})["aliases"] == ["emergency"]
    with pytest.raises(ValidationError):
        parse_semantic_definition("term", {})

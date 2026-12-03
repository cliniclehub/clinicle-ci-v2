"""Team package export document shape (offline)."""

from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

from app.v1.intelligence_teams.schema import TeamExportRequest
from app.v1.intelligence_teams.services import TeamService


def test_export_package_shape(monkeypatch):
    org_id = uuid4()
    team = SimpleNamespace(
        id=uuid4(),
        name="Clinic",
        description="Desc",
        instructions="Do no harm",
    )

    class FakeQuery:
        def __init__(self, rows):
            self.rows = rows

        def filter(self, *args, **kwargs):
            return self

        def order_by(self, *args, **kwargs):
            return self

        def join(self, *args, **kwargs):
            return self

        def all(self):
            return self.rows

        def first(self):
            return self.rows[0] if self.rows else None

    db = MagicMock()

    def query(model, *rest):
        name = getattr(model, "__name__", str(model))
        if "IntelligenceTeam" in name and not rest:
            return FakeQuery([team])
        return FakeQuery([])

    db.query.side_effect = query
    monkeypatch.setattr(TeamService, "_get", staticmethod(lambda *_a, **_k: team))

    result = TeamService.export_package(
        db, org_id, TeamExportRequest(team_id=team.id, format="package")
    )
    assert result.filename.endswith(".team.json")
    assert result.document["version"] == 2
    assert result.document["package"]["teams"][0]["name"] == "Clinic"
    assert result.summary["teams"] == 1

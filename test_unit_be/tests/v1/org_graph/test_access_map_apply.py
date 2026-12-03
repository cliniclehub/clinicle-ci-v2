"""AccessMap staged grant/revoke helpers."""

from app.v1.org_graph.access_map import _audience_dict, _same_audience, _with_target
from app.v1.org_graph.schema import Audience, MapTarget


def test_with_target_grant_and_revoke_team():
    base = Audience(everyone=False, teams=[], people=[])
    granted = _with_target(base, MapTarget(kind="team", id="t1"), True)
    assert granted.teams == ["t1"]
    revoked = _with_target(granted, MapTarget(kind="team", id="t1"), False)
    assert revoked.teams == []


def test_with_target_everyone_and_person():
    base = Audience(everyone=False, teams=[], people=[])
    everyone = _with_target(base, MapTarget(kind="everyone"), True)
    assert everyone.everyone is True
    person = _with_target(everyone, MapTarget(kind="person", email="Ada@Example.com"), True)
    assert person.people == ["ada@example.com"]


def test_audience_dict_and_same():
    parsed = _audience_dict({"everyone": True, "teams": ["b", "a"], "people": ["X@Y.com"]})
    assert parsed.teams == ["a", "b"]
    assert parsed.people == ["x@y.com"]
    assert _same_audience(parsed, Audience(everyone=True, teams=["b", "a"], people=["x@y.com"]))

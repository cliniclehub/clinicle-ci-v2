"""Hosted AccessMap: staged grant/revoke apply with revision checks (no OS ACLs)."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Set, Tuple
from uuid import UUID, uuid4

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.v1.agents.model import Agent
from app.v1.bot_builder.model import BotBuilderBotConfig, BotBuilderPublication
from app.v1.intelligence_teams.model import IntelligenceTeam, IntelligenceTeamAgent, IntelligenceTeamMember
from app.v1.org_graph.model import OrgGraphAuthApply, OrgGraphLayout, OrgGraphOrchestrator
from app.v1.org_graph.schema import (
    AccessMapApplyRequest,
    AccessMapApplyResult,
    AccessMapBot,
    AccessMapChange,
    AccessMapLayoutRequest,
    AccessMapPerson,
    AccessMapTeam,
    AccessMapView,
    Audience,
    DepartmentAclPublishRequest,
    DepartmentAclPublishResult,
    MapTarget,
)
from app.v1.users.model import User

MAX_MAP_CHANGES = 200
NEW_TEAM_PREFIX = "new:"
MAX_LAYOUT_NODES = 2000


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)


def _audience_dict(raw: Any) -> Audience:
    data = raw if isinstance(raw, dict) else {}
    teams = [str(t) for t in (data.get("teams") or []) if t]
    people = [str(p).strip().lower() for p in (data.get("people") or []) if p]
    return Audience(
        everyone=bool(data.get("everyone", False)),
        teams=sorted(set(teams)),
        people=sorted(set(people)),
    )


def _with_target(access: Audience, target: MapTarget, granted: bool) -> Audience:
    teams = list(access.teams)
    people = list(access.people)
    everyone = access.everyone
    if target.kind == "everyone":
        everyone = granted
    elif target.kind == "team":
        tid = str(target.id)
        if granted and tid not in teams:
            teams.append(tid)
        if not granted:
            teams = [t for t in teams if t != tid]
    else:
        email = (target.email or "").strip().lower()
        if granted and email and email not in people:
            people.append(email)
        if not granted:
            people = [p for p in people if p != email]
    return Audience(everyone=everyone, teams=sorted(set(teams)), people=sorted(set(people)))


def _same_audience(a: Audience, b: Audience) -> bool:
    return (
        a.everyone == b.everyone
        and sorted(a.teams) == sorted(b.teams)
        and sorted(a.people) == sorted(b.people)
    )


class AccessMapService:
    @staticmethod
    def view(db: Session, organization_id: UUID) -> AccessMapView:
        teams = AccessMapService._teams(db, organization_id)
        live_team_ids = {t.id for t in teams}
        bots = AccessMapService._bots(db, organization_id, live_team_ids)
        people = AccessMapService._people(db, organization_id)
        orchestrator_order = AccessMapService._orchestrator_order(db, organization_id, bots)
        layout = AccessMapService._layout(db, organization_id)
        revision = AccessMapService._revision(bots, teams, people, orchestrator_order)
        return AccessMapView(
            revision=revision,
            bots=bots,
            teams=teams,
            people=people,
            orchestrator_order=orchestrator_order,
            layout=layout,
        )

    @staticmethod
    def apply(
        db: Session,
        organization_id: UUID,
        user_id: Optional[UUID],
        payload: AccessMapApplyRequest,
    ) -> AccessMapApplyResult:
        if len(payload.changes) > MAX_MAP_CHANGES:
            raise BadRequestError(f"Send at most {MAX_MAP_CHANGES} changes with the map's revision.")
        current = AccessMapService.view(db, organization_id)
        if payload.revision != current.revision:
            raise ConflictError("The map changed since you loaded it. Review the current map and publish again.")

        created_teams: Dict[str, str] = {}
        archived: Set[str] = set()
        touched: Dict[str, Tuple[Audience, Audience]] = {}
        ranking: Optional[List[str]] = None
        on_map = {str(b.id) for b in current.bots}
        orchestrators = {str(b.id) for b in current.bots if b.bot_type == "orchestrator"}
        live_team_ids = {t.id for t in current.teams}

        def resolve_team_id(team_id: str) -> str:
            if team_id.startswith(NEW_TEAM_PREFIX):
                real = created_teams.get(team_id)
                if not real:
                    raise BadRequestError(f"Group {team_id} does not exist.")
                return real
            if team_id in archived:
                raise BadRequestError(f"Group {team_id} does not exist.")
            team = (
                db.query(IntelligenceTeam)
                .filter(IntelligenceTeam.id == UUID(team_id), IntelligenceTeam.organization_id == organization_id)
                .first()
            )
            if not team:
                raise BadRequestError(f"Group {team_id} does not exist.")
            return str(team.id)

        def ensure_working(bot_id: str) -> None:
            if bot_id in touched:
                return
            bot = next((b for b in current.bots if str(b.id) == bot_id), None)
            if not bot or bot.access is None:
                raise BadRequestError("Publish this bot before giving people access on the map.")
            original = bot.access
            live = Audience(
                everyone=original.everyone,
                teams=[t for t in original.teams if t not in archived and t in live_team_ids],
                people=list(original.people),
            )
            touched[bot_id] = (live, original)

        for change in payload.changes:
            ranking = AccessMapService._apply_change(
                db,
                organization_id,
                user_id,
                change,
                on_map=on_map,
                orchestrators=orchestrators,
                created_teams=created_teams,
                archived=archived,
                touched=touched,
                ensure_working=ensure_working,
                resolve_team_id=resolve_team_id,
                ranking=ranking,
            )

        published: List[Dict[str, Any]] = []
        for bot_id, (access, original) in touched.items():
            cleaned = Audience(
                everyone=access.everyone,
                teams=[t for t in access.teams if t not in archived],
                people=list(access.people),
            )
            if _same_audience(cleaned, original):
                continue
            version = AccessMapService._publish_access(db, organization_id, UUID(bot_id), cleaned)
            published.append({"botId": bot_id, "version": version})

        for team_id in list(archived):
            AccessMapService._archive_team(db, organization_id, UUID(team_id))

        if ranking is not None:
            AccessMapService._save_orchestrator_order(db, organization_id, [UUID(x) for x in ranking])

        change_payloads = [c.model_dump(by_alias=True, mode="json") for c in payload.changes]
        row = OrgGraphAuthApply(
            organization_id=organization_id,
            applied_by=user_id,
            summary=f"AccessMap apply: {len(payload.changes)} change(s), {len(published)} published",
            revision=payload.revision,
            changes=change_payloads,
            snapshot={
                "published": published,
                "createdTeams": created_teams,
                "ordered": ranking is not None,
            },
        )
        db.add(row)
        db.commit()

        view = AccessMapService.view(db, organization_id)
        return AccessMapApplyResult(
            view=view,
            published=published,
            created_teams=created_teams,
            apply_id=row.id,
        )

    @staticmethod
    def save_layout(
        db: Session,
        organization_id: UUID,
        user_id: Optional[UUID],
        payload: AccessMapLayoutRequest,
    ) -> AccessMapView:
        if len(payload.nodes) > MAX_LAYOUT_NODES:
            raise BadRequestError(f"Save at most {MAX_LAYOUT_NODES} positions.")
        db.query(OrgGraphLayout).filter(OrgGraphLayout.organization_id == organization_id).delete()
        for key, point in payload.nodes.items():
            db.add(
                OrgGraphLayout(
                    organization_id=organization_id,
                    node_key=key[:320],
                    x=float(point.x),
                    y=float(point.y),
                    updated_by=user_id,
                )
            )
        db.commit()
        return AccessMapService.view(db, organization_id)

    @staticmethod
    def publish_department_acl(
        db: Session,
        organization_id: UUID,
        user_id: Optional[UUID],
        payload: DepartmentAclPublishRequest,
    ) -> DepartmentAclPublishResult:
        """Grant each team-linked agent audience access to that team (department → bot ACL)."""
        team = (
            db.query(IntelligenceTeam)
            .filter(IntelligenceTeam.id == payload.team_id, IntelligenceTeam.organization_id == organization_id)
            .first()
        )
        if not team:
            raise NotFoundError("Team not found")
        links = (
            db.query(IntelligenceTeamAgent)
            .filter(
                IntelligenceTeamAgent.organization_id == organization_id,
                IntelligenceTeamAgent.team_id == payload.team_id,
            )
            .all()
        )
        if not links:
            raise BadRequestError("Assign agents to the team before publishing department ACL.")

        published: List[Dict[str, Any]] = []
        team_key = str(team.id)
        for link in links:
            agent = (
                db.query(Agent)
                .filter(Agent.id == link.agent_id, Agent.organization_id == organization_id)
                .first()
            )
            if not agent:
                continue
            access = _audience_dict((agent.access_config or {}).get("audience") or agent.access_config)
            if team_key not in access.teams:
                access = Audience(
                    everyone=access.everyone,
                    teams=sorted(set([*access.teams, team_key])),
                    people=list(access.people),
                )
            version = AccessMapService._publish_access(db, organization_id, agent.id, access)
            published.append({"botId": str(agent.id), "version": version, "teamId": team_key})

        row = OrgGraphAuthApply(
            organization_id=organization_id,
            applied_by=user_id,
            summary=f"Department ACL publish for team {team.name}",
            changes=[{"kind": "departmentAcl", "teamId": team_key}],
            snapshot={"published": published, "teamId": team_key},
        )
        db.add(row)
        db.commit()
        return DepartmentAclPublishResult(
            team_id=team.id,
            team_name=team.name,
            published=published,
            apply_id=row.id,
        )

    @staticmethod
    def _apply_change(
        db: Session,
        organization_id: UUID,
        user_id: Optional[UUID],
        change: AccessMapChange,
        *,
        on_map: Set[str],
        orchestrators: Set[str],
        created_teams: Dict[str, str],
        archived: Set[str],
        touched: Dict[str, Tuple[Audience, Audience]],
        ensure_working,
        resolve_team_id,
        ranking: Optional[List[str]],
    ) -> Optional[List[str]]:
        kind = change.kind
        if kind in {"grant", "revoke"}:
            bot_id = str(change.bot_id)
            if bot_id not in on_map:
                raise BadRequestError("This bot is not on the map.")
            target = change.target
            if target is None:
                raise BadRequestError("grant/revoke needs a target.")
            resolved = target
            if target.kind == "team":
                resolved = MapTarget(kind="team", id=resolve_team_id(str(target.id)))
            elif target.kind == "person":
                email = (target.email or "").strip().lower()
                if not email or "@" not in email:
                    raise BadRequestError("Use an email address.")
                resolved = MapTarget(kind="person", email=email)
            ensure_working(bot_id)
            access, original = touched[bot_id]
            touched[bot_id] = (_with_target(access, resolved, granted=(kind == "grant")), original)
            return ranking

        if kind == "createTeam":
            client_id = change.team_id or f"{NEW_TEAM_PREFIX}{uuid4().hex[:8]}"
            if not client_id.startswith(NEW_TEAM_PREFIX):
                raise BadRequestError(f"Name a new group {NEW_TEAM_PREFIX}<id>.")
            if client_id in created_teams:
                raise BadRequestError(f"Group {client_id} is created twice.")
            name = (change.name or "").strip()
            if not name:
                raise BadRequestError("Group name is required.")
            team = IntelligenceTeam(
                organization_id=organization_id,
                name=name[:255],
                description=(change.description or "")[:2000] or None,
                created_by=user_id,
            )
            db.add(team)
            db.flush()
            created_teams[client_id] = str(team.id)
            return ranking

        if kind == "updateTeam":
            tid = resolve_team_id(str(change.team_id))
            team = (
                db.query(IntelligenceTeam)
                .filter(IntelligenceTeam.id == UUID(tid), IntelligenceTeam.organization_id == organization_id)
                .first()
            )
            if not team:
                raise BadRequestError(f"Group {change.team_id} does not exist.")
            if change.name is not None:
                team.name = change.name.strip()[:255]
            if change.description is not None:
                team.description = change.description
            db.flush()
            return ranking

        if kind == "archiveTeam":
            archived.add(resolve_team_id(str(change.team_id)))
            return ranking

        if kind in {"addMember", "removeMember"}:
            tid = resolve_team_id(str(change.team_id))
            email = (change.email or "").strip().lower()
            if not email or "@" not in email:
                raise BadRequestError("Use an email address.")
            user = (
                db.query(User)
                .filter(User.organization_id == organization_id, User.email.ilike(email))
                .first()
            )
            if not user:
                raise BadRequestError(f"No user with email {email}.")
            existing = (
                db.query(IntelligenceTeamMember)
                .filter(
                    IntelligenceTeamMember.team_id == UUID(tid),
                    IntelligenceTeamMember.organization_id == organization_id,
                    IntelligenceTeamMember.user_id == user.id,
                )
                .first()
            )
            if kind == "addMember" and not existing:
                db.add(
                    IntelligenceTeamMember(
                        team_id=UUID(tid),
                        organization_id=organization_id,
                        user_id=user.id,
                        role_label="member",
                    )
                )
                db.flush()
            if kind == "removeMember" and existing:
                db.delete(existing)
                db.flush()
            return ranking

        if kind == "orderOrchestrators":
            ids = [str(x) for x in (change.bot_ids or [])]
            stranger = next((i for i in ids if i not in orchestrators), None)
            if stranger:
                raise BadRequestError(f"{stranger} is not a published orchestrator on the map.")
            return list(dict.fromkeys(ids))

        raise BadRequestError(f"Unknown change kind: {kind}")

    @staticmethod
    def _teams(db: Session, organization_id: UUID) -> List[AccessMapTeam]:
        rows = (
            db.query(IntelligenceTeam)
            .filter(IntelligenceTeam.organization_id == organization_id)
            .order_by(IntelligenceTeam.name.asc())
            .all()
        )
        out: List[AccessMapTeam] = []
        for team in rows:
            members = (
                db.query(IntelligenceTeamMember, User)
                .join(User, User.id == IntelligenceTeamMember.user_id)
                .filter(
                    IntelligenceTeamMember.organization_id == organization_id,
                    IntelligenceTeamMember.team_id == team.id,
                )
                .all()
            )
            emails = sorted({(u.email or "").strip().lower() for _, u in members if u and u.email})
            out.append(
                AccessMapTeam(
                    id=str(team.id),
                    name=team.name,
                    members=emails,
                    description=team.description or "",
                    color=None,
                )
            )
        return out

    @staticmethod
    def _people(db: Session, organization_id: UUID) -> List[AccessMapPerson]:
        users = (
            db.query(User)
            .filter(User.organization_id == organization_id)
            .order_by(User.email.asc())
            .all()
        )
        return [
            AccessMapPerson(
                email=(u.email or "").strip().lower(),
                name=f"{u.first_name} {u.last_name}".strip() or u.email,
                role="member",
            )
            for u in users
            if u.email
        ]

    @staticmethod
    def _bots(db: Session, organization_id: UUID, live_team_ids: Set[str]) -> List[AccessMapBot]:
        agents = (
            db.query(Agent)
            .filter(Agent.organization_id == organization_id, Agent.is_active.is_(True))
            .order_by(Agent.name.asc())
            .all()
        )
        pubs = {
            str(p.agent_id): p
            for p in db.query(BotBuilderPublication)
            .filter(
                BotBuilderPublication.organization_id == organization_id,
                BotBuilderPublication.state == "active",
            )
            .all()
        }
        configs = (
            db.query(BotBuilderBotConfig)
            .filter(
                BotBuilderBotConfig.organization_id == organization_id,
                BotBuilderBotConfig.status.in_(("published", "draft")),
            )
            .all()
        )
        published_config: Dict[str, Dict[str, Any]] = {}
        has_draft: Set[str] = set()
        for cfg in configs:
            key = str(cfg.agent_id)
            if cfg.status == "draft":
                has_draft.add(key)
            pub = pubs.get(key)
            if pub and cfg.status == "published" and cfg.version == pub.version:
                published_config[key] = cfg.config or {}
            elif key not in published_config and cfg.status == "published":
                published_config[key] = cfg.config or {}

        out: List[AccessMapBot] = []
        for agent in agents:
            key = str(agent.id)
            config = published_config.get(key)
            access_raw = None
            bot_type = None
            delegation = None
            knowledge = False
            version = None
            state = None
            if config:
                access_raw = config.get("access")
                bot_type = config.get("botType") or config.get("bot_type")
                if not bot_type:
                    match = next(
                        (c for c in configs if str(c.agent_id) == key and c.status == "published"),
                        None,
                    )
                    bot_type = match.bot_type if match else None
                caps = config.get("capabilities") or {}
                knowledge = bool((caps.get("rag") or {}).get("enabled"))
                dele = caps.get("delegation") or {}
                if dele.get("enabled"):
                    delegation = {
                        "scope": dele.get("scope") or "listed",
                        "agentIds": list(dele.get("agentIds") or dele.get("agent_ids") or []),
                    }
                pub = pubs.get(key)
                if pub:
                    version = pub.version
                    state = pub.state
            if access_raw is None:
                access_raw = (agent.access_config or {}).get("audience") or {
                    "everyone": (agent.visibility or "everyone") == "everyone",
                    "teams": [],
                    "people": [],
                }
            access = _audience_dict(access_raw)
            access = Audience(
                everyone=access.everyone,
                teams=[t for t in access.teams if t in live_team_ids],
                people=list(access.people),
            )
            out.append(
                AccessMapBot(
                    id=agent.id,
                    name=agent.name,
                    description=agent.description or "",
                    bot_type=bot_type,
                    state=state,
                    version=version,
                    access=access,
                    knowledge=knowledge,
                    delegation=delegation,
                    has_draft=key in has_draft,
                )
            )
        return out

    @staticmethod
    def _orchestrator_order(db: Session, organization_id: UUID, bots: List[AccessMapBot]) -> List[str]:
        orchestrators = [str(b.id) for b in bots if b.bot_type == "orchestrator"]
        known = set(orchestrators)
        ranked = (
            db.query(OrgGraphOrchestrator)
            .filter(OrgGraphOrchestrator.organization_id == organization_id)
            .order_by(OrgGraphOrchestrator.position.asc(), OrgGraphOrchestrator.agent_id.asc())
            .all()
        )
        ordered = [str(r.agent_id) for r in ranked if str(r.agent_id) in known]
        return [*ordered, *[oid for oid in orchestrators if oid not in ordered]]

    @staticmethod
    def _layout(db: Session, organization_id: UUID) -> Dict[str, Dict[str, float]]:
        rows = db.query(OrgGraphLayout).filter(OrgGraphLayout.organization_id == organization_id).all()
        return {r.node_key: {"x": float(r.x), "y": float(r.y)} for r in rows}

    @staticmethod
    def _revision(
        bots: List[AccessMapBot],
        teams: List[AccessMapTeam],
        people: List[AccessMapPerson],
        orchestrator_order: List[str],
    ) -> str:
        payload = {
            "bots": [
                {
                    "id": str(b.id),
                    "access": b.access.model_dump() if b.access else None,
                    "botType": b.bot_type,
                    "version": b.version,
                }
                for b in sorted(bots, key=lambda x: str(x.id))
            ],
            "teams": [
                {"id": t.id, "name": t.name, "members": sorted(t.members)}
                for t in sorted(teams, key=lambda x: x.id)
            ],
            "people": [{"email": p.email} for p in sorted(people, key=lambda x: x.email)],
            "orchestratorOrder": orchestrator_order,
        }
        return hashlib.sha256(_canonical(payload).encode("utf-8")).hexdigest()[:32]

    @staticmethod
    def _publish_access(db: Session, organization_id: UUID, agent_id: UUID, access: Audience) -> int:
        agent = (
            db.query(Agent)
            .filter(Agent.id == agent_id, Agent.organization_id == organization_id)
            .first()
        )
        if not agent:
            raise NotFoundError("Agent not found")
        cfg = dict(agent.access_config or {})
        cfg["audience"] = access.model_dump()
        agent.access_config = cfg
        if access.everyone:
            agent.visibility = "everyone"
        elif access.teams or access.people:
            agent.visibility = "restricted"
        else:
            agent.visibility = "private"

        pub = (
            db.query(BotBuilderPublication)
            .filter(
                BotBuilderPublication.organization_id == organization_id,
                BotBuilderPublication.agent_id == agent_id,
                BotBuilderPublication.state == "active",
            )
            .first()
        )
        version = 1
        if pub:
            row = (
                db.query(BotBuilderBotConfig)
                .filter(
                    BotBuilderBotConfig.organization_id == organization_id,
                    BotBuilderBotConfig.agent_id == agent_id,
                    BotBuilderBotConfig.version == pub.version,
                    BotBuilderBotConfig.status == "published",
                )
                .first()
            )
            if row:
                config = dict(row.config or {})
                config["access"] = access.model_dump()
                next_version = int(pub.version) + 1
                row.status = "superseded"
                now = datetime.now(timezone.utc)
                new_row = BotBuilderBotConfig(
                    organization_id=organization_id,
                    agent_id=agent_id,
                    version=next_version,
                    status="published",
                    bot_type=row.bot_type,
                    config=config,
                    note="Access Map change",
                    created_by=row.created_by,
                    published_by=row.published_by,
                    published_at=now,
                )
                db.add(new_row)
                pub.version = next_version
                version = next_version
            else:
                version = int(pub.version)
        db.flush()
        return version

    @staticmethod
    def _archive_team(db: Session, organization_id: UUID, team_id: UUID) -> None:
        team = (
            db.query(IntelligenceTeam)
            .filter(IntelligenceTeam.id == team_id, IntelligenceTeam.organization_id == organization_id)
            .first()
        )
        if team:
            db.delete(team)
            db.flush()

    @staticmethod
    def _save_orchestrator_order(db: Session, organization_id: UUID, agent_ids: List[UUID]) -> None:
        db.query(OrgGraphOrchestrator).filter(OrgGraphOrchestrator.organization_id == organization_id).delete()
        for index, agent_id in enumerate(agent_ids):
            db.add(
                OrgGraphOrchestrator(
                    organization_id=organization_id,
                    agent_id=agent_id,
                    position=index,
                )
            )
        db.flush()

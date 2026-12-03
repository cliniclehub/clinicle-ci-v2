"""Resolve the signed-in person's orchestrator and reachable bots from AccessMap audiences."""

from __future__ import annotations

from typing import List, Optional, Set
from uuid import UUID

from sqlalchemy.orm import Session

from app.v1.agents.model import Agent
from app.v1.intelligence_teams.model import IntelligenceTeam, IntelligenceTeamMember
from app.v1.orchestrator.schema import (
    MyOrchestratorResponse,
    OrchestratorBot,
    PersonRosterResponse,
    RosterBot,
)
from app.v1.org_graph.access_map import AccessMapService
from app.v1.users.model import User


class OrchestratorService:
    @staticmethod
    def my_orchestrator(db: Session, organization_id: UUID, user: User) -> MyOrchestratorResponse:
        roster = OrchestratorService.person_roster(db, organization_id, user)
        bots = [
            OrchestratorBot(bot_id=b.bot_id, name=b.name, description=b.description) for b in roster.bots
        ]
        return MyOrchestratorResponse(orchestrator=roster.orchestrator, bots=bots)

    @staticmethod
    def person_roster(
        db: Session, organization_id: UUID, user: User, email: Optional[str] = None
    ) -> PersonRosterResponse:
        target_email = (email or user.email or "").strip().lower()
        view = AccessMapService.view(db, organization_id)
        memberships = (
            db.query(IntelligenceTeam)
            .join(IntelligenceTeamMember, IntelligenceTeamMember.team_id == IntelligenceTeam.id)
            .join(User, User.id == IntelligenceTeamMember.user_id)
            .filter(
                IntelligenceTeam.organization_id == organization_id,
                User.organization_id == organization_id,
                User.email.ilike(target_email),
            )
            .all()
        )
        team_ids = {str(t.id) for t in memberships}
        groups = [{"id": str(t.id), "name": t.name} for t in memberships]

        accessible: List[Agent] = []
        agent_by_id = {
            str(a.id): a
            for a in db.query(Agent)
            .filter(Agent.organization_id == organization_id, Agent.is_active.is_(True))
            .all()
        }
        for bot in view.bots:
            access = bot.access
            if access is None:
                continue
            if OrchestratorService._may_access(access.everyone, access.teams, access.people, team_ids, target_email):
                agent = agent_by_id.get(str(bot.id))
                if agent:
                    accessible.append(agent)

        orchestrators = [b for b in view.bots if b.bot_type == "orchestrator" and str(b.id) in {str(a.id) for a in accessible}]
        order = view.orchestrator_order
        ordered = sorted(
            orchestrators,
            key=lambda b: order.index(str(b.id)) if str(b.id) in order else len(order),
        )
        primary = ordered[0] if ordered else None
        outranked = [
            OrchestratorBot(bot_id=b.id, name=b.name, description=b.description or "")
            for b in ordered[1:]
        ]
        orchestrator = (
            OrchestratorBot(bot_id=primary.id, name=primary.name, description=primary.description or "")
            if primary
            else None
        )

        reachable_ids: Set[str] = set()
        if primary and primary.delegation:
            scope = (primary.delegation or {}).get("scope") or "listed"
            if scope == "accessible":
                reachable_ids = {str(a.id) for a in accessible if str(a.id) != str(primary.id)}
            else:
                reachable_ids = {
                    str(x)
                    for x in (primary.delegation or {}).get("agentIds") or []
                    if str(x) in {str(a.id) for a in accessible}
                }
        elif not primary:
            reachable_ids = {str(a.id) for a in accessible}

        bots: List[RosterBot] = []
        unreachable: List[RosterBot] = []
        for agent in accessible:
            if primary and str(agent.id) == str(primary.id):
                continue
            entry = RosterBot(
                bot_id=agent.id,
                name=agent.name,
                description=agent.description or "",
                documents=0,
                warnings=[],
            )
            if str(agent.id) in reachable_ids or primary is None:
                bots.append(entry)
            else:
                unreachable.append(entry)

        person_name = f"{user.first_name} {user.last_name}".strip() if user.email.lower() == target_email else target_email
        if email and email.lower() != (user.email or "").lower():
            other = (
                db.query(User)
                .filter(User.organization_id == organization_id, User.email.ilike(target_email))
                .first()
            )
            if other:
                person_name = f"{other.first_name} {other.last_name}".strip()

        return PersonRosterResponse(
            person={"email": target_email, "name": person_name or target_email},
            groups=groups,
            orchestrator=orchestrator,
            outranked=outranked,
            bots=bots,
            unreachable=unreachable,
        )

    @staticmethod
    def _may_access(
        everyone: bool,
        teams: List[str],
        people: List[str],
        member_teams: Set[str],
        email: str,
    ) -> bool:
        if everyone:
            return True
        if email and email in {p.lower() for p in people}:
            return True
        return bool(member_teams.intersection(set(teams)))

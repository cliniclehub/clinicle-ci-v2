from __future__ import annotations

from datetime import datetime, timezone
from typing import Dict, List, Optional, Set
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.v1.agents.model import Agent
from app.v1.conversations.model import Conversation, ConversationMessage
from app.v1.intelligence_teams.model import IntelligenceTeam, IntelligenceTeamAgent, IntelligenceTeamMember
from app.v1.intelligence_teams.schema import (
    TEAM_MAP_INSTRUCTIONS_MAX_BYTES,
    TeamAgentCreate,
    TeamAgentResponse,
    TeamAgentUpdate,
    TeamCreate,
    TeamInstructionsResponse,
    TeamInstructionsUpdate,
    TeamMapAgent,
    TeamMapComposeDelivery,
    TeamMapComposeRequest,
    TeamMapComposeResponse,
    TeamMapEdge,
    TeamMapResponse,
    TeamMapSection,
    TeamMemberCreate,
    TeamMemberResponse,
    TeamResponse,
    TeamUpdate,
)
from app.v1.tool_approvals.model import ToolApproval


class TeamService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: TeamCreate) -> TeamResponse:
        row = IntelligenceTeam(
            organization_id=organization_id,
            name=payload.name,
            description=payload.description,
            instructions=(payload.instructions or "").strip(),
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A team named '{payload.name}' already exists") from exc
        return TeamService._to(db, row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[TeamResponse]:
        rows = (
            db.query(IntelligenceTeam)
            .filter(IntelligenceTeam.organization_id == organization_id)
            .order_by(IntelligenceTeam.name.asc())
            .all()
        )
        return [TeamService._to(db, r) for r in rows]

    @staticmethod
    def update(db: Session, organization_id: UUID, team_id: UUID, payload: TeamUpdate) -> TeamResponse:
        row = TeamService._get(db, organization_id, team_id)
        if payload.name is not None:
            row.name = payload.name
        if payload.description is not None:
            row.description = payload.description
        if payload.instructions is not None:
            TeamService._assert_instructions_size(payload.instructions)
            row.instructions = payload.instructions
        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A team with that name already exists") from exc
        return TeamService._to(db, row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, team_id: UUID) -> None:
        row = TeamService._get(db, organization_id, team_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def add_member(
        db: Session, organization_id: UUID, team_id: UUID, payload: TeamMemberCreate
    ) -> TeamMemberResponse:
        TeamService._get(db, organization_id, team_id)
        row = IntelligenceTeamMember(
            team_id=team_id,
            organization_id=organization_id,
            user_id=payload.user_id,
            role_label=payload.role_label,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("User is already a team member") from exc
        return TeamMemberResponse(
            id=row.id,
            team_id=row.team_id,
            organization_id=row.organization_id,
            user_id=row.user_id,
            role_label=row.role_label,
            created_at=row.created_at,
        )

    @staticmethod
    def list_members(db: Session, organization_id: UUID, team_id: UUID) -> List[TeamMemberResponse]:
        TeamService._get(db, organization_id, team_id)
        rows = (
            db.query(IntelligenceTeamMember)
            .filter(
                IntelligenceTeamMember.organization_id == organization_id,
                IntelligenceTeamMember.team_id == team_id,
            )
            .all()
        )
        return [
            TeamMemberResponse(
                id=r.id,
                team_id=r.team_id,
                organization_id=r.organization_id,
                user_id=r.user_id,
                role_label=r.role_label,
                created_at=r.created_at,
            )
            for r in rows
        ]

    @staticmethod
    def remove_member(db: Session, organization_id: UUID, team_id: UUID, member_id: int) -> None:
        TeamService._get(db, organization_id, team_id)
        row = (
            db.query(IntelligenceTeamMember)
            .filter(
                IntelligenceTeamMember.id == member_id,
                IntelligenceTeamMember.team_id == team_id,
                IntelligenceTeamMember.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Team member not found")
        db.delete(row)
        db.commit()

    #---------------------------------
    # TeamMap — agent membership
    #---------------------------------
    @staticmethod
    def assign_agent(
        db: Session, organization_id: UUID, team_id: UUID, payload: TeamAgentCreate
    ) -> TeamAgentResponse:
        TeamService._get(db, organization_id, team_id)
        agent = TeamService._get_agent(db, organization_id, payload.agent_id)
        existing = (
            db.query(IntelligenceTeamAgent)
            .filter(
                IntelligenceTeamAgent.organization_id == organization_id,
                IntelligenceTeamAgent.agent_id == payload.agent_id,
            )
            .first()
        )
        if existing:
            existing.team_id = team_id
            existing.chief = bool(payload.chief)
            if payload.layout is not None:
                existing.layout = payload.layout
            row = existing
        else:
            row = IntelligenceTeamAgent(
                team_id=team_id,
                organization_id=organization_id,
                agent_id=payload.agent_id,
                chief=bool(payload.chief),
                layout=payload.layout or {},
            )
            db.add(row)
        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("Agent is already assigned to a team") from exc
        return TeamService._to_agent(row, agent)

    @staticmethod
    def update_agent(
        db: Session,
        organization_id: UUID,
        team_id: UUID,
        agent_id: UUID,
        payload: TeamAgentUpdate,
    ) -> TeamAgentResponse:
        TeamService._get(db, organization_id, team_id)
        row = (
            db.query(IntelligenceTeamAgent)
            .filter(
                IntelligenceTeamAgent.organization_id == organization_id,
                IntelligenceTeamAgent.team_id == team_id,
                IntelligenceTeamAgent.agent_id == agent_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Team agent not found")
        if payload.team_id is not None and payload.team_id != team_id:
            TeamService._get(db, organization_id, payload.team_id)
            row.team_id = payload.team_id
        if payload.chief is not None:
            row.chief = payload.chief
        if payload.layout is not None:
            row.layout = payload.layout
        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("Could not update team agent") from exc
        agent = TeamService._get_agent(db, organization_id, row.agent_id)
        return TeamService._to_agent(row, agent)

    @staticmethod
    def remove_agent(db: Session, organization_id: UUID, team_id: UUID, agent_id: UUID) -> None:
        TeamService._get(db, organization_id, team_id)
        row = (
            db.query(IntelligenceTeamAgent)
            .filter(
                IntelligenceTeamAgent.organization_id == organization_id,
                IntelligenceTeamAgent.team_id == team_id,
                IntelligenceTeamAgent.agent_id == agent_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Team agent not found")
        db.delete(row)
        db.commit()

    @staticmethod
    def get_instructions(
        db: Session, organization_id: UUID, team_id: UUID
    ) -> TeamInstructionsResponse:
        row = TeamService._get(db, organization_id, team_id)
        return TeamInstructionsResponse(
            team_id=row.id,
            text=row.instructions or "",
            updated_at=row.updated_at,
            max_bytes=TEAM_MAP_INSTRUCTIONS_MAX_BYTES,
        )

    @staticmethod
    def put_instructions(
        db: Session,
        organization_id: UUID,
        team_id: UUID,
        payload: TeamInstructionsUpdate,
    ) -> TeamInstructionsResponse:
        row = TeamService._get(db, organization_id, team_id)
        TeamService._assert_instructions_size(payload.text)
        row.instructions = payload.text
        db.commit()
        db.refresh(row)
        return TeamInstructionsResponse(
            team_id=row.id,
            text=row.instructions or "",
            updated_at=row.updated_at,
            max_bytes=TEAM_MAP_INSTRUCTIONS_MAX_BYTES,
        )

    @staticmethod
    def get_map(db: Session, organization_id: UUID) -> TeamMapResponse:
        teams = (
            db.query(IntelligenceTeam)
            .filter(IntelligenceTeam.organization_id == organization_id)
            .order_by(IntelligenceTeam.name.asc())
            .all()
        )
        memberships = (
            db.query(IntelligenceTeamAgent)
            .filter(IntelligenceTeamAgent.organization_id == organization_id)
            .all()
        )
        agents = {
            a.id: a
            for a in db.query(Agent).filter(Agent.organization_id == organization_id).all()
        }
        assigned_ids: Set[UUID] = {m.agent_id for m in memberships}
        by_team: Dict[UUID, List[IntelligenceTeamAgent]] = {}
        for membership in memberships:
            by_team.setdefault(membership.team_id, []).append(membership)

        sections: List[TeamMapSection] = []
        for team in teams:
            team_agents = by_team.get(team.id, [])
            mapped = [
                TeamService._map_agent(m, agents.get(m.agent_id))
                for m in sorted(team_agents, key=lambda r: (not r.chief, str(r.agent_id)))
                if m.agent_id in agents
            ]
            preview = (team.instructions or "").strip()
            sections.append(
                TeamMapSection(
                    id=team.id,
                    name=team.name,
                    instructions_preview=(preview[:160] + "…") if len(preview) > 160 else (preview or None),
                    agents=mapped,
                )
            )

        unassigned = [
            TeamMapAgent(
                agent_id=agent.id,
                name=agent.name,
                title=agent.title,
                chief=False,
                is_active=bool(agent.is_active),
                activity="idle" if agent.is_active else "parked",
                layout={},
            )
            for agent in sorted(agents.values(), key=lambda a: a.name.lower())
            if agent.id not in assigned_ids
        ]

        edges = TeamService._build_edges(db, organization_id, set(agents.keys()))
        return TeamMapResponse(
            teams=sections,
            unassigned=unassigned,
            edges=edges,
            agent_count=len(agents),
        )

    @staticmethod
    def compose(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        payload: TeamMapComposeRequest,
    ) -> TeamMapComposeResponse:
        """Fan-out map composer text to agents (creates/uses direct conversations; no LLM turn)."""
        agents = {
            a.id: a
            for a in db.query(Agent).filter(Agent.organization_id == organization_id).all()
        }
        by_name = {a.name.strip().lower(): a for a in agents.values()}
        teams = {
            t.id: t
            for t in db.query(IntelligenceTeam)
            .filter(IntelligenceTeam.organization_id == organization_id)
            .all()
        }
        memberships = (
            db.query(IntelligenceTeamAgent)
            .filter(IntelligenceTeamAgent.organization_id == organization_id)
            .all()
        )
        team_agents: Dict[UUID, List[UUID]] = {}
        for membership in memberships:
            team_agents.setdefault(membership.team_id, []).append(membership.agent_id)

        target_ids: Set[UUID] = set()
        unresolved: List[str] = []
        raw_targets = payload.targets or []
        if not raw_targets:
            unresolved.append("(empty targets)")
        for raw in raw_targets:
            token = (raw or "").strip()
            if not token:
                continue
            lowered = token.lstrip("@").strip().lower()
            if lowered in {"everyone", "all"}:
                target_ids.update(agents.keys())
                continue
            # team id
            try:
                team_uuid = UUID(token)
            except ValueError:
                team_uuid = None
            if team_uuid and team_uuid in teams:
                target_ids.update(team_agents.get(team_uuid, []))
                continue
            # team name
            team_match = next((t for t in teams.values() if t.name.strip().lower() == lowered), None)
            if team_match:
                target_ids.update(team_agents.get(team_match.id, []))
                continue
            # agent id
            try:
                agent_uuid = UUID(token)
            except ValueError:
                agent_uuid = None
            if agent_uuid and agent_uuid in agents:
                target_ids.add(agent_uuid)
                continue
            agent = by_name.get(lowered)
            if agent:
                target_ids.add(agent.id)
                continue
            unresolved.append(token)

        deliveries: List[TeamMapComposeDelivery] = []
        for agent_id in sorted(target_ids, key=str):
            conversation = TeamService._ensure_direct_conversation(
                db, organization_id, user_id, agent_id, agents[agent_id].name
            )
            msg = ConversationMessage(
                conversation_id=conversation.id,
                organization_id=organization_id,
                role="user",
                content=payload.text,
                citations=[],
                tool_calls=[],
                agent_id=None,
                pinned=False,
                metadata_={"source": "team-map-compose"},
                created_by=user_id,
            )
            db.add(msg)
            conversation.updated_at = datetime.now(timezone.utc)
            deliveries.append(
                TeamMapComposeDelivery(agent_id=agent_id, conversation_id=conversation.id)
            )
        db.commit()
        return TeamMapComposeResponse(deliveries=deliveries, unresolved=unresolved)

    #---------------------------------
    # Helpers
    #---------------------------------
    @staticmethod
    def _get(db: Session, organization_id: UUID, team_id: UUID) -> IntelligenceTeam:
        row = (
            db.query(IntelligenceTeam)
            .filter(IntelligenceTeam.id == team_id, IntelligenceTeam.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Team not found")
        return row

    @staticmethod
    def _get_agent(db: Session, organization_id: UUID, agent_id: UUID) -> Agent:
        row = (
            db.query(Agent)
            .filter(Agent.id == agent_id, Agent.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Agent not found")
        return row

    @staticmethod
    def _assert_instructions_size(text: str) -> None:
        if len(text.encode("utf-8")) > TEAM_MAP_INSTRUCTIONS_MAX_BYTES:
            raise BadRequestError(
                f"instructions exceed {TEAM_MAP_INSTRUCTIONS_MAX_BYTES} bytes"
            )

    @staticmethod
    def _to(db: Session, row: IntelligenceTeam) -> TeamResponse:
        member_count = (
            db.query(func.count(IntelligenceTeamMember.id))
            .filter(IntelligenceTeamMember.team_id == row.id)
            .scalar()
            or 0
        )
        agent_count = (
            db.query(func.count(IntelligenceTeamAgent.id))
            .filter(IntelligenceTeamAgent.team_id == row.id)
            .scalar()
            or 0
        )
        return TeamResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            description=row.description,
            instructions=getattr(row, "instructions", None) or "",
            member_count=member_count,
            agent_count=agent_count,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_agent(row: IntelligenceTeamAgent, agent: Agent) -> TeamAgentResponse:
        return TeamAgentResponse(
            id=row.id,
            team_id=row.team_id,
            organization_id=row.organization_id,
            agent_id=row.agent_id,
            name=agent.name,
            title=agent.title,
            chief=bool(row.chief),
            is_active=bool(agent.is_active),
            activity="idle" if agent.is_active else "parked",
            layout=row.layout or {},
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _map_agent(row: IntelligenceTeamAgent, agent: Optional[Agent]) -> TeamMapAgent:
        if agent is None:
            return TeamMapAgent(
                agent_id=row.agent_id,
                name=str(row.agent_id),
                chief=bool(row.chief),
                layout=row.layout or {},
            )
        return TeamMapAgent(
            agent_id=agent.id,
            name=agent.name,
            title=agent.title,
            chief=bool(row.chief),
            is_active=bool(agent.is_active),
            activity="idle" if agent.is_active else "parked",
            layout=row.layout or {},
        )

    @staticmethod
    def _build_edges(
        db: Session, organization_id: UUID, agent_ids: Set[UUID]
    ) -> List[TeamMapEdge]:
        """Privacy-safe collaboration/handoff edges (ids + state only; no message bodies)."""
        edges: Dict[str, TeamMapEdge] = {}

        def edge_key(a: UUID, b: UUID) -> str:
            return ":".join(sorted([str(a), str(b)]))

        rooms = (
            db.query(Conversation)
            .filter(
                Conversation.organization_id == organization_id,
                Conversation.mode == "room",
            )
            .order_by(Conversation.updated_at.desc())
            .limit(200)
            .all()
        )
        for room in rooms:
            participants = []
            for raw in room.participant_agent_ids or []:
                try:
                    participants.append(UUID(str(raw)))
                except ValueError:
                    continue
            participants = [p for p in participants if p in agent_ids]
            if len(participants) < 2:
                continue
            source, target = participants[0], participants[1]
            key = edge_key(source, target)
            if key not in edges:
                edges[key] = TeamMapEdge(
                    source_agent_id=source,
                    target_agent_id=target,
                    state="connected",
                    conversation_id=room.id,
                    last_at=room.updated_at,
                )

        pending = (
            db.query(ToolApproval)
            .filter(
                ToolApproval.organization_id == organization_id,
                ToolApproval.status == "pending",
                ToolApproval.agent_id.isnot(None),
            )
            .order_by(ToolApproval.created_at.desc())
            .limit(100)
            .all()
        )
        for approval in pending:
            if approval.agent_id not in agent_ids or not approval.conversation_id:
                continue
            conversation = (
                db.query(Conversation)
                .filter(
                    Conversation.id == approval.conversation_id,
                    Conversation.organization_id == organization_id,
                )
                .first()
            )
            if not conversation:
                continue
            peers = []
            for raw in conversation.participant_agent_ids or []:
                try:
                    peers.append(UUID(str(raw)))
                except ValueError:
                    continue
            peers = [p for p in peers if p in agent_ids and p != approval.agent_id]
            peer = peers[0] if peers else conversation.agent_id
            if not peer or peer not in agent_ids or peer == approval.agent_id:
                continue
            key = edge_key(peer, approval.agent_id)
            edges[key] = TeamMapEdge(
                source_agent_id=peer,
                target_agent_id=approval.agent_id,
                state="queued",
                reason=approval.tool_name,
                conversation_id=conversation.id,
                last_at=approval.created_at,
            )

        return list(edges.values())

    @staticmethod
    def _ensure_direct_conversation(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        agent_id: UUID,
        agent_name: str,
    ) -> Conversation:
        existing = (
            db.query(Conversation)
            .filter(
                Conversation.organization_id == organization_id,
                Conversation.agent_id == agent_id,
                Conversation.mode == "direct",
                Conversation.status == "active",
            )
            .order_by(Conversation.updated_at.desc())
            .first()
        )
        if existing:
            return existing
        row = Conversation(
            organization_id=organization_id,
            title=f"Team map → {agent_name}",
            agent_id=agent_id,
            mode="direct",
            participant_agent_ids=[str(agent_id)],
            routing_mode="mention",
            created_by=user_id,
        )
        db.add(row)
        db.flush()
        return row

    @staticmethod
    def export_package(
        db: Session, organization_id: UUID, payload: "TeamExportRequest"
    ) -> "TeamExportResponse":
        from app.v1.intelligence_teams.schema import TeamExportRequest, TeamExportResponse
        from app.v1.users.model import User

        if not isinstance(payload, TeamExportRequest):
            payload = TeamExportRequest.model_validate(payload)

        if payload.team_id:
            team = TeamService._get(db, organization_id, payload.team_id)
            teams = [team]
        else:
            teams = (
                db.query(IntelligenceTeam)
                .filter(IntelligenceTeam.organization_id == organization_id)
                .order_by(IntelligenceTeam.name.asc())
                .all()
            )
            if not teams:
                raise BadRequestError("Create a team before exporting")

        packages = []
        for team in teams:
            agents_payload = []
            if payload.include_agents:
                links = (
                    db.query(IntelligenceTeamAgent, Agent)
                    .join(Agent, Agent.id == IntelligenceTeamAgent.agent_id)
                    .filter(
                        IntelligenceTeamAgent.organization_id == organization_id,
                        IntelligenceTeamAgent.team_id == team.id,
                    )
                    .all()
                )
                for link, agent in links:
                    agents_payload.append(
                        {
                            "name": agent.name,
                            "title": agent.title,
                            "description": agent.description,
                            "instructions": agent.instructions,
                            "chief": bool(link.chief),
                            "layout": link.layout or {},
                        }
                    )
            members_payload = []
            if payload.include_members:
                members = (
                    db.query(IntelligenceTeamMember, User)
                    .join(User, User.id == IntelligenceTeamMember.user_id)
                    .filter(
                        IntelligenceTeamMember.organization_id == organization_id,
                        IntelligenceTeamMember.team_id == team.id,
                    )
                    .all()
                )
                for member, user in members:
                    members_payload.append(
                        {
                            "email": user.email,
                            "roleLabel": member.role_label,
                        }
                    )
            packages.append(
                {
                    "name": team.name,
                    "description": team.description,
                    "instructions": team.instructions or "",
                    "agents": agents_payload,
                    "members": members_payload,
                }
            )

        name = (payload.name or (teams[0].name if len(teams) == 1 else "teams")).strip()
        document = {
            "format": payload.format,
            "version": 2,
            "kind": "team",
            "package": {
                "name": name,
                "teams": packages,
            },
        }
        slug = "".join(ch if ch.isalnum() or ch in "-_" else "-" for ch in name.lower()).strip("-") or "team"
        return TeamExportResponse(
            document=document,
            filename=f"{slug}.team.json",
            summary={
                "teams": len(packages),
                "agents": sum(len(p["agents"]) for p in packages),
                "members": sum(len(p["members"]) for p in packages),
            },
        )

    @staticmethod
    def import_package(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        payload: "TeamImportRequest",
    ) -> "TeamImportResponse":
        from app.v1.intelligence_teams.schema import TeamImportRequest, TeamImportResponse
        from app.v1.users.model import User

        if not isinstance(payload, TeamImportRequest):
            payload = TeamImportRequest.model_validate(payload)

        document = payload.document or {}
        pkg = document.get("package") if isinstance(document.get("package"), dict) else document
        teams_data = pkg.get("teams") if isinstance(pkg, dict) else None
        if not isinstance(teams_data, list) or not teams_data:
            # single-team shorthand
            if isinstance(pkg, dict) and pkg.get("name"):
                teams_data = [pkg]
            else:
                raise BadRequestError("Package must include at least one team")

        first = teams_data[0]
        team_name = str(first.get("name") or "").strip()
        if not team_name:
            raise BadRequestError("Team name is required")

        warnings: List[str] = []
        agents_linked = 0
        members_added = 0
        team_id: Optional[UUID] = None

        if payload.dry_run:
            return TeamImportResponse(
                team_id=None,
                team_name=team_name,
                agents_linked=len(first.get("agents") or []),
                members_added=len(first.get("members") or []),
                dry_run=True,
                warnings=warnings,
            )

        existing = (
            db.query(IntelligenceTeam)
            .filter(
                IntelligenceTeam.organization_id == organization_id,
                IntelligenceTeam.name == team_name,
            )
            .first()
        )
        if existing:
            team = existing
            if first.get("description") is not None:
                team.description = first.get("description")
            if first.get("instructions") is not None:
                team.instructions = str(first.get("instructions") or "")
        else:
            team = IntelligenceTeam(
                organization_id=organization_id,
                name=team_name[:255],
                description=first.get("description"),
                instructions=str(first.get("instructions") or ""),
                created_by=user_id,
            )
            db.add(team)
            db.flush()
        team_id = team.id

        for agent_spec in first.get("agents") or []:
            if not isinstance(agent_spec, dict):
                continue
            name = str(agent_spec.get("name") or "").strip()
            if not name:
                continue
            agent = (
                db.query(Agent)
                .filter(Agent.organization_id == organization_id, Agent.name == name)
                .first()
            )
            if not agent:
                agent = Agent(
                    organization_id=organization_id,
                    name=name[:255],
                    title=agent_spec.get("title"),
                    description=agent_spec.get("description"),
                    instructions=str(agent_spec.get("instructions") or ""),
                    created_by=user_id,
                )
                db.add(agent)
                db.flush()
            link = (
                db.query(IntelligenceTeamAgent)
                .filter(
                    IntelligenceTeamAgent.organization_id == organization_id,
                    IntelligenceTeamAgent.agent_id == agent.id,
                )
                .first()
            )
            if link and link.team_id != team.id:
                link.team_id = team.id
                link.chief = bool(agent_spec.get("chief"))
                link.layout = agent_spec.get("layout") or {}
                agents_linked += 1
            elif not link:
                db.add(
                    IntelligenceTeamAgent(
                        team_id=team.id,
                        organization_id=organization_id,
                        agent_id=agent.id,
                        chief=bool(agent_spec.get("chief")),
                        layout=agent_spec.get("layout") or {},
                    )
                )
                agents_linked += 1

        for member_spec in first.get("members") or []:
            if not isinstance(member_spec, dict):
                continue
            email = str(member_spec.get("email") or "").strip().lower()
            if not email:
                continue
            user = (
                db.query(User)
                .filter(User.organization_id == organization_id, User.email.ilike(email))
                .first()
            )
            if not user:
                warnings.append(f"Skipped unknown member {email}")
                continue
            exists = (
                db.query(IntelligenceTeamMember)
                .filter(
                    IntelligenceTeamMember.team_id == team.id,
                    IntelligenceTeamMember.user_id == user.id,
                )
                .first()
            )
            if exists:
                continue
            db.add(
                IntelligenceTeamMember(
                    team_id=team.id,
                    organization_id=organization_id,
                    user_id=user.id,
                    role_label=str(member_spec.get("roleLabel") or "member")[:64],
                )
            )
            members_added += 1

        db.commit()
        return TeamImportResponse(
            team_id=team_id,
            team_name=team_name,
            agents_linked=agents_linked,
            members_added=members_added,
            dry_run=False,
            warnings=warnings,
        )

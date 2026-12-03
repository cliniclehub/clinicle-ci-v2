from __future__ import annotations
from typing import List
from uuid import UUID
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from app.common.business_exceptions import ConflictError, NotFoundError
from app.v1.intelligence_teams.model import IntelligenceTeam, IntelligenceTeamMember
from app.v1.intelligence_teams.schema import TeamCreate, TeamMemberCreate, TeamMemberResponse, TeamResponse, TeamUpdate

class TeamService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: TeamCreate) -> TeamResponse:
        row = IntelligenceTeam(organization_id=organization_id, name=payload.name, description=payload.description, created_by=user_id)
        try:
            db.add(row); db.commit(); db.refresh(row)
        except IntegrityError as exc:
            db.rollback(); raise ConflictError(f"A team named '{payload.name}' already exists") from exc
        return TeamService._to(db, row)
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[TeamResponse]:
        rows = db.query(IntelligenceTeam).filter(IntelligenceTeam.organization_id == organization_id).order_by(IntelligenceTeam.name.asc()).all()
        return [TeamService._to(db, r) for r in rows]
    @staticmethod
    def update(db: Session, organization_id: UUID, team_id: UUID, payload: TeamUpdate) -> TeamResponse:
        row = TeamService._get(db, organization_id, team_id)
        for f in ("name", "description"):
            v = getattr(payload, f)
            if v is not None: setattr(row, f, v)
        try:
            db.commit(); db.refresh(row)
        except IntegrityError as exc:
            db.rollback(); raise ConflictError("A team with that name already exists") from exc
        return TeamService._to(db, row)
    @staticmethod
    def delete(db: Session, organization_id: UUID, team_id: UUID) -> None:
        row = TeamService._get(db, organization_id, team_id)
        db.delete(row); db.commit()
    @staticmethod
    def add_member(db: Session, organization_id: UUID, team_id: UUID, payload: TeamMemberCreate) -> TeamMemberResponse:
        TeamService._get(db, organization_id, team_id)
        row = IntelligenceTeamMember(team_id=team_id, organization_id=organization_id, user_id=payload.user_id, role_label=payload.role_label)
        try:
            db.add(row); db.commit(); db.refresh(row)
        except IntegrityError as exc:
            db.rollback(); raise ConflictError("User is already a team member") from exc
        return TeamMemberResponse(id=row.id, team_id=row.team_id, organization_id=row.organization_id, user_id=row.user_id, role_label=row.role_label, created_at=row.created_at)
    @staticmethod
    def list_members(db: Session, organization_id: UUID, team_id: UUID) -> List[TeamMemberResponse]:
        TeamService._get(db, organization_id, team_id)
        rows = db.query(IntelligenceTeamMember).filter(IntelligenceTeamMember.organization_id == organization_id, IntelligenceTeamMember.team_id == team_id).all()
        return [TeamMemberResponse(id=r.id, team_id=r.team_id, organization_id=r.organization_id, user_id=r.user_id, role_label=r.role_label, created_at=r.created_at) for r in rows]
    @staticmethod
    def _get(db, organization_id, team_id):
        row = db.query(IntelligenceTeam).filter(IntelligenceTeam.id == team_id, IntelligenceTeam.organization_id == organization_id).first()
        if not row: raise NotFoundError("Team not found")
        return row
    @staticmethod
    def _to(db, row: IntelligenceTeam) -> TeamResponse:
        count = db.query(func.count(IntelligenceTeamMember.id)).filter(IntelligenceTeamMember.team_id == row.id).scalar() or 0
        return TeamResponse(id=row.id, organization_id=row.organization_id, name=row.name, description=row.description, member_count=count, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)

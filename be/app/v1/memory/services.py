from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple
from uuid import UUID

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.common.business_exceptions import NotFoundError
from app.v1.memory.model import MemoryEntry, MemoryRevision
from app.v1.memory.schema import (
    MemoryCreate,
    MemoryJournalCreate,
    MemoryResponse,
    MemoryRevisionResponse,
    MemoryTopicSummary,
    MemoryTreeNode,
    MemoryTreeResponse,
    MemoryUpdate,
    MemoryUpkeepReport,
    MemoryUpkeepRequest,
)

_MAX_LIST = 500


class MemoryService:
    #---------------------------------
    # CRUD
    #---------------------------------
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: Optional[UUID], payload: MemoryCreate) -> MemoryResponse:
        row = MemoryEntry(
            organization_id=organization_id,
            agent_id=payload.agent_id,
            title=payload.title,
            content=payload.content,
            tags=payload.tags or [],
            kind=payload.kind,
            topic=payload.topic,
            pinned=payload.pinned,
            entry_date=payload.entry_date,
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return MemoryService._to(row)

    @staticmethod
    def list(
        db: Session,
        organization_id: UUID,
        *,
        agent_id: Optional[UUID] = None,
        kind: Optional[str] = None,
        topic: Optional[str] = None,
        query: Optional[str] = None,
        include_org_scope: bool = True,
    ) -> List[MemoryResponse]:
        q = db.query(MemoryEntry).filter(MemoryEntry.organization_id == organization_id)
        if agent_id is not None:
            if include_org_scope:
                q = q.filter(or_(MemoryEntry.agent_id == agent_id, MemoryEntry.agent_id.is_(None)))
            else:
                q = q.filter(MemoryEntry.agent_id == agent_id)
        if kind:
            q = q.filter(MemoryEntry.kind == kind)
        if topic:
            q = q.filter(MemoryEntry.topic == topic.strip().lower())
        if query:
            like = f"%{query.strip()}%"
            q = q.filter(or_(MemoryEntry.title.ilike(like), MemoryEntry.content.ilike(like)))
        rows = q.order_by(MemoryEntry.pinned.desc(), MemoryEntry.updated_at.desc()).limit(_MAX_LIST).all()
        return [MemoryService._to(r) for r in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, entry_id: UUID) -> MemoryResponse:
        return MemoryService._to(MemoryService._get(db, organization_id, entry_id))

    @staticmethod
    def update(
        db: Session,
        organization_id: UUID,
        entry_id: UUID,
        payload: MemoryUpdate,
        *,
        revised_by: Optional[UUID] = None,
    ) -> MemoryResponse:
        row = MemoryService._get(db, organization_id, entry_id)
        data = payload.model_dump(exclude_unset=True)
        will_change_content = any(
            field in data and data[field] is not None and getattr(row, field) != data[field]
            for field in ("title", "content", "topic")
        )
        if will_change_content:
            db.add(
                MemoryRevision(
                    organization_id=organization_id,
                    entry_id=row.id,
                    title=row.title,
                    content=row.content,
                    topic=row.topic,
                    kind=row.kind or "note",
                    revised_by=revised_by,
                )
            )
        for field in ("title", "content", "tags", "topic", "pinned"):
            if field in data and data[field] is not None:
                setattr(row, field, data[field])
        db.commit()
        db.refresh(row)
        return MemoryService._to(row)

    @staticmethod
    def list_revisions(
        db: Session, organization_id: UUID, entry_id: UUID, *, limit: int = 50
    ) -> List[MemoryRevisionResponse]:
        MemoryService._get(db, organization_id, entry_id)
        rows = (
            db.query(MemoryRevision)
            .filter(
                MemoryRevision.organization_id == organization_id,
                MemoryRevision.entry_id == entry_id,
            )
            .order_by(MemoryRevision.id.desc())
            .limit(max(1, min(limit, 200)))
            .all()
        )
        return [MemoryService._to_revision(r) for r in rows]

    @staticmethod
    def revert(
        db: Session,
        organization_id: UUID,
        entry_id: UUID,
        revision_id: int,
        *,
        revised_by: Optional[UUID] = None,
    ) -> MemoryResponse:
        row = MemoryService._get(db, organization_id, entry_id)
        revision = (
            db.query(MemoryRevision)
            .filter(
                MemoryRevision.id == revision_id,
                MemoryRevision.entry_id == entry_id,
                MemoryRevision.organization_id == organization_id,
            )
            .first()
        )
        if not revision:
            raise NotFoundError("Memory revision not found")
        db.add(
            MemoryRevision(
                organization_id=organization_id,
                entry_id=row.id,
                title=row.title,
                content=row.content,
                topic=row.topic,
                kind=row.kind or "note",
                revised_by=revised_by,
            )
        )
        row.title = revision.title
        row.content = revision.content
        row.topic = revision.topic
        row.kind = revision.kind
        db.commit()
        db.refresh(row)
        return MemoryService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, entry_id: UUID) -> None:
        row = MemoryService._get(db, organization_id, entry_id)
        db.delete(row)
        db.commit()

    #---------------------------------
    # Topics / journal
    #---------------------------------
    @staticmethod
    def topics(db: Session, organization_id: UUID, agent_id: Optional[UUID] = None) -> List[MemoryTopicSummary]:
        q = db.query(MemoryEntry.topic, func.count(MemoryEntry.id), func.max(MemoryEntry.updated_at)).filter(
            MemoryEntry.organization_id == organization_id,
            MemoryEntry.topic.isnot(None),
        )
        if agent_id is not None:
            q = q.filter(or_(MemoryEntry.agent_id == agent_id, MemoryEntry.agent_id.is_(None)))
        rows = q.group_by(MemoryEntry.topic).order_by(MemoryEntry.topic.asc()).all()
        return [MemoryTopicSummary(topic=t, entries=int(n), last_updated=last) for t, n, last in rows]

    @staticmethod
    def append_journal(
        db: Session, organization_id: UUID, user_id: Optional[UUID], payload: MemoryJournalCreate
    ) -> MemoryResponse:
        day = payload.entry_date or date.today()
        title = f"Journal {day.isoformat()}" + (f" · {payload.topic}" if payload.topic else "")
        return MemoryService.create(
            db,
            organization_id,
            user_id,
            MemoryCreate(
                title=title,
                content=payload.content,
                agent_id=payload.agent_id,
                kind="journal",
                topic=payload.topic,
                entry_date=day,
            ),
        )

    #---------------------------------
    # MEMORY.md-style tree overview
    #---------------------------------
    @staticmethod
    def tree(
        db: Session,
        organization_id: UUID,
        *,
        agent_id: Optional[UUID] = None,
    ) -> MemoryTreeResponse:
        rows = MemoryService.list(
            db, organization_id, agent_id=agent_id, include_org_scope=True
        )
        by_kind: Dict[str, Dict[str, List[MemoryResponse]]] = defaultdict(lambda: defaultdict(list))
        for row in rows:
            topic = (row.topic or "general").strip() or "general"
            by_kind[row.kind or "note"][topic].append(row)

        roots: List[MemoryTreeNode] = []
        for kind in ("topic", "note", "journal", "team"):
            topics = by_kind.get(kind) or {}
            if not topics:
                continue
            kind_children: List[MemoryTreeNode] = []
            for topic, entries in sorted(topics.items()):
                path = f"MEMORY/{kind}/{topic}"
                kind_children.append(
                    MemoryTreeNode(
                        id=f"folder:{kind}:{topic}",
                        label=topic,
                        kind="folder",
                        path=path,
                        children=[
                            MemoryTreeNode(
                                id=str(entry.id),
                                label=entry.title,
                                kind="entry",
                                path=f"{path}/{entry.id}",
                                entry_id=entry.id,
                            )
                            for entry in entries
                        ],
                    )
                )
            roots.append(
                MemoryTreeNode(
                    id=f"kind:{kind}",
                    label=kind,
                    kind="folder",
                    path=f"MEMORY/{kind}",
                    children=kind_children,
                )
            )
        return MemoryTreeResponse(roots=roots, entry_count=len(rows))

    #---------------------------------
    # Runtime helpers (hosted equivalent of reading MEMORY.md)
    #---------------------------------
    @staticmethod
    def search_for_runtime(
        db: Session,
        organization_id: UUID,
        agent_id: Optional[UUID],
        query: str,
        limit: int = 8,
    ) -> List[MemoryEntry]:
        q = db.query(MemoryEntry).filter(MemoryEntry.organization_id == organization_id)
        if agent_id is not None:
            q = q.filter(or_(MemoryEntry.agent_id == agent_id, MemoryEntry.agent_id.is_(None)))
        else:
            q = q.filter(MemoryEntry.agent_id.is_(None))
        rows = q.order_by(MemoryEntry.pinned.desc(), MemoryEntry.updated_at.desc()).limit(200).all()
        terms = [t for t in (query or "").lower().split() if len(t) > 2]
        scored: List[Tuple[int, MemoryEntry]] = []
        for row in rows:
            haystack = f"{row.title} {row.content} {row.topic or ''}".lower()
            score = sum(1 for t in terms if t in haystack) + (3 if row.pinned else 0)
            if score > 0 or not terms:
                scored.append((score, row))
        scored.sort(key=lambda item: item[0], reverse=True)
        return [row for _, row in scored[:limit]]

    @staticmethod
    def search(
        db: Session,
        organization_id: UUID,
        query: str,
        limit: int = 8,
        agent_id: Optional[UUID] = None,
    ) -> List[MemoryEntry]:
        """Tool-facing search (org-scope memory plus the agent's own entries when given)."""
        return MemoryService.search_for_runtime(db, organization_id, agent_id, query, limit)

    @staticmethod
    def write_for_runtime(
        db: Session,
        organization_id: UUID,
        user_id: Optional[UUID],
        agent_id: Optional[UUID],
        *,
        title: str,
        content: str,
        topic: Optional[str] = None,
        kind: str = "note",
    ) -> MemoryResponse:
        kind = kind if kind in ("note", "topic", "journal", "team") else "note"
        return MemoryService.create(
            db,
            organization_id,
            user_id,
            MemoryCreate(
                title=(title or "Agent note")[:255],
                content=content[:20000],
                agent_id=agent_id,
                kind=kind,
                topic=topic,
                entry_date=date.today() if kind == "journal" else None,
            ),
        )

    #---------------------------------
    # Upkeep
    #---------------------------------
    @staticmethod
    def upkeep(db: Session, organization_id: UUID, payload: MemoryUpkeepRequest) -> MemoryUpkeepReport:
        q = db.query(MemoryEntry).filter(MemoryEntry.organization_id == organization_id)
        if payload.agent_id is not None:
            q = q.filter(MemoryEntry.agent_id == payload.agent_id)
        rows = q.order_by(MemoryEntry.created_at.asc()).limit(5000).all()

        duplicates = 0
        seen: Dict[Tuple[Any, str, str, str], MemoryEntry] = {}
        survivors: List[MemoryEntry] = []
        for row in rows:
            key = (row.agent_id, row.kind, (row.title or "").strip().lower(), (row.content or "").strip().lower())
            if key in seen:
                duplicates += 1
                if not payload.dry_run:
                    db.delete(row)
                continue
            seen[key] = row
            survivors.append(row)

        cutoff = date.today() - timedelta(days=payload.journal_retention_days)
        groups: Dict[Tuple[Any, str], List[MemoryEntry]] = defaultdict(list)
        for row in survivors:
            if row.kind != "journal" or row.pinned:
                continue
            day = row.entry_date or (row.created_at.date() if isinstance(row.created_at, datetime) else None)
            if day is not None and day < cutoff:
                groups[(row.agent_id, row.topic or "general")].append(row)

        compacted = 0
        summaries = 0
        for (agent_id, topic), entries in groups.items():
            compacted += len(entries)
            summaries += 1
            if payload.dry_run:
                continue
            lines = []
            for entry in sorted(entries, key=lambda e: (e.entry_date or date.min, e.id.hex if e.id else "")):
                lines.append(f"- {(entry.entry_date or '').__str__()}: {entry.content.strip()[:200]}")
            existing = (
                db.query(MemoryEntry)
                .filter(
                    MemoryEntry.organization_id == organization_id,
                    MemoryEntry.kind == "topic",
                    MemoryEntry.topic == topic,
                    MemoryEntry.agent_id == agent_id if agent_id else MemoryEntry.agent_id.is_(None),
                    MemoryEntry.title == f"Journal summary: {topic}",
                )
                .first()
            )
            body = "\n".join(lines)
            if existing:
                existing.content = (existing.content + "\n" + body)[-100000:]
            else:
                db.add(
                    MemoryEntry(
                        organization_id=organization_id,
                        agent_id=agent_id,
                        title=f"Journal summary: {topic}",
                        content=body,
                        tags=["journal-summary"],
                        kind="topic",
                        topic=topic,
                    )
                )
            for entry in entries:
                db.delete(entry)

        if not payload.dry_run:
            db.commit()
        return MemoryUpkeepReport(
            duplicates_removed=duplicates,
            journal_entries_compacted=compacted,
            topic_summaries_written=summaries,
            dry_run=payload.dry_run,
        )

    #---------------------------------
    # Internals
    #---------------------------------
    @staticmethod
    def _get(db: Session, organization_id: UUID, entry_id: UUID) -> MemoryEntry:
        row = (
            db.query(MemoryEntry)
            .filter(MemoryEntry.id == entry_id, MemoryEntry.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Memory entry not found")
        return row

    @staticmethod
    def _to(row: MemoryEntry) -> MemoryResponse:
        return MemoryResponse(
            id=row.id,
            organization_id=row.organization_id,
            agent_id=row.agent_id,
            title=row.title,
            content=row.content,
            tags=row.tags or [],
            kind=row.kind or "note",
            topic=row.topic,
            pinned=bool(row.pinned),
            entry_date=row.entry_date,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_revision(row: MemoryRevision) -> MemoryRevisionResponse:
        return MemoryRevisionResponse(
            id=row.id,
            organization_id=row.organization_id,
            entry_id=row.entry_id,
            title=row.title,
            content=row.content,
            topic=row.topic,
            kind=row.kind or "note",
            revised_by=row.revised_by,
            created_at=row.created_at,
        )

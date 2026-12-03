from typing import List, Optional
from uuid import UUID

from pydantic import Field

from app.common.base_schema import CamelModel


class OrchestratorBot(CamelModel):
    bot_id: UUID
    name: str
    description: str = ""


class MyOrchestratorResponse(CamelModel):
    orchestrator: Optional[OrchestratorBot] = None
    bots: List[OrchestratorBot] = Field(default_factory=list)


class RosterBot(CamelModel):
    bot_id: UUID
    name: str
    description: str = ""
    documents: int = 0
    warnings: List[str] = Field(default_factory=list)


class PersonRosterResponse(CamelModel):
    person: dict
    groups: List[dict] = Field(default_factory=list)
    orchestrator: Optional[OrchestratorBot] = None
    outranked: List[OrchestratorBot] = Field(default_factory=list)
    bots: List[RosterBot] = Field(default_factory=list)
    unreachable: List[RosterBot] = Field(default_factory=list)

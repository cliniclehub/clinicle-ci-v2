from typing import Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.common.api_response_schema import SuccessMessages, success_response
from app.common.app_logger import get_logger
from app.common.auth_helper import assert_permission, get_current_user, UserTokenInfo
from app.common.business_exceptions import NotFoundError
from app.common.database_pool import get_db
from app.v1.auth.permissions import ORG_KNOWLEDGE_BASE_READ, ORG_KNOWLEDGE_BASE_WRITE
from app.v1.knowledge_base.schema import (
    DataRoomSyncRequest,
    KnowledgeAskRequest,
    KnowledgeBaseCreate,
    KnowledgeBaseUpdate,
    KnowledgeDocumentCreate,
    KnowledgeDocumentUpdate,
)
from app.v1.knowledge_base.services import KnowledgeBaseService

logger = get_logger(__name__)
router = APIRouter(prefix="/knowledge-base", tags=["Knowledge Base"])


def _require_org_id(current_user: UserTokenInfo) -> UUID:
    if not current_user.organization_id:
        raise NotFoundError("Organization not found in token")
    return current_user.organization_id


#********************************************************************************
# Knowledge bases
#********************************************************************************
@router.post("/")
async def create_knowledge_base(
    payload: KnowledgeBaseCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    method_logger = logger.get_method_logger("create_knowledge_base")
    method_logger.info(
        "Creating knowledge base",
        extra={"organization_id": str(org_id), "knowledge_base_name": payload.name},
    )
    data = KnowledgeBaseService.create_knowledge_base(db, org_id, current_user.id, payload)
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.CREATED,
    )


@router.get("/")
async def list_knowledge_bases(
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_READ)
    org_id = _require_org_id(current_user)
    rows = KnowledgeBaseService.list_knowledge_bases(db, org_id)
    return success_response(
        data=[row.model_dump(by_alias=True) for row in rows],
        message=SuccessMessages.LISTED,
    )


@router.get("/{knowledge_base_id}")
async def get_knowledge_base(
    knowledge_base_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_READ)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.get_knowledge_base(db, org_id, knowledge_base_id)
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.RETRIEVED,
    )


@router.patch("/{knowledge_base_id}")
async def update_knowledge_base(
    knowledge_base_id: UUID,
    payload: KnowledgeBaseUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.update_knowledge_base(db, org_id, knowledge_base_id, payload)
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.UPDATED,
    )


@router.delete("/{knowledge_base_id}")
async def delete_knowledge_base(
    knowledge_base_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    KnowledgeBaseService.delete_knowledge_base(db, org_id, knowledge_base_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


#********************************************************************************
# Documents
#********************************************************************************
@router.post("/{knowledge_base_id}/documents")
async def create_document(
    knowledge_base_id: UUID,
    payload: KnowledgeDocumentCreate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.create_document(
        db, org_id, current_user.id, knowledge_base_id, payload
    )
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.CREATED,
    )


@router.get("/{knowledge_base_id}/documents")
async def list_documents(
    knowledge_base_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_READ)
    org_id = _require_org_id(current_user)
    rows = KnowledgeBaseService.list_documents(db, org_id, knowledge_base_id)
    return success_response(
        data=[row.model_dump(by_alias=True) for row in rows],
        message=SuccessMessages.LISTED,
    )


@router.get("/{knowledge_base_id}/documents/{document_id}")
async def get_document(
    knowledge_base_id: UUID,
    document_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_READ)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.get_document(db, org_id, knowledge_base_id, document_id)
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.RETRIEVED,
    )


@router.patch("/{knowledge_base_id}/documents/{document_id}")
async def update_document(
    knowledge_base_id: UUID,
    document_id: UUID,
    payload: KnowledgeDocumentUpdate,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.update_document(
        db, org_id, current_user.id, knowledge_base_id, document_id, payload
    )
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.UPDATED,
    )


@router.post("/{knowledge_base_id}/documents/{document_id}/reindex")
async def reindex_document(
    knowledge_base_id: UUID,
    document_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.reindex_document(db, org_id, knowledge_base_id, document_id)
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.OPERATION_COMPLETED,
    )


@router.delete("/{knowledge_base_id}/documents/{document_id}")
async def delete_document(
    knowledge_base_id: UUID,
    document_id: UUID,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    KnowledgeBaseService.delete_document(db, org_id, knowledge_base_id, document_id)
    return success_response(data=None, message=SuccessMessages.DELETED)


#********************************************************************************
# Ask with citations
#********************************************************************************
@router.post("/{knowledge_base_id}/ask")
async def ask_knowledge_base(
    knowledge_base_id: UUID,
    payload: KnowledgeAskRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_READ)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.ask(
        db, org_id, current_user.id, knowledge_base_id, payload
    )
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.RETRIEVED,
    )


#********************************************************************************
# Lexical search
#********************************************************************************
@router.get("/{knowledge_base_id}/search")
async def search_knowledge_base(
    knowledge_base_id: UUID,
    q: str = Query(..., min_length=1, description="Search query"),
    limit: Optional[int] = Query(20, ge=1, le=20),
    mode: Optional[str] = Query("lexical", description="lexical | hybrid | semantic"),
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_READ)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.search(
        db, org_id, knowledge_base_id, q, limit=limit or 20, mode=mode or "lexical"
    )
    return success_response(
        data=data.model_dump(by_alias=True),
        message=SuccessMessages.LISTED,
    )


@router.post("/{knowledge_base_id}/data-room/sync")
async def sync_data_room(
    knowledge_base_id: UUID,
    payload: DataRoomSyncRequest,
    current_user: UserTokenInfo = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    assert_permission(current_user, ORG_KNOWLEDGE_BASE_WRITE)
    org_id = _require_org_id(current_user)
    data = KnowledgeBaseService.sync_data_room(
        db, org_id, current_user.id, knowledge_base_id, payload
    )
    return success_response(
        data=data.model_dump(by_alias=True, mode="json"),
        message=SuccessMessages.OPERATION_COMPLETED,
    )

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import ConflictError, NotFoundError, ValidationError
from app.v1.agents.model import Agent
from app.v1.channels.model import ChannelDelivery, ChannelHook
from app.v1.channels.outbound import OutboundResult, post_slack_message, post_webhook, resolve_vault_ref
from app.v1.channels.schema import (
    ChannelDeliverRequest,
    ChannelDeliveryResponse,
    ChannelHookConfig,
    ChannelHookCreate,
    ChannelHookResponse,
    ChannelHookUpdate,
)
from app.v1.conversations.model import Conversation


class ChannelService:
    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: UUID, payload: ChannelHookCreate
    ) -> ChannelHookResponse:
        ChannelService._assert_agent(db, organization_id, payload.agent_id)
        ChannelService._assert_conversation(db, organization_id, payload.conversation_id)
        row = ChannelHook(
            organization_id=organization_id,
            name=payload.name,
            kind=payload.kind,
            enabled=payload.enabled,
            agent_id=payload.agent_id,
            conversation_id=payload.conversation_id,
            config=payload.config.model_dump(by_alias=False),
            created_by=user_id,
        )
        db.add(row)
        try:
            db.commit()
        except Exception as exc:  # noqa: BLE001
            db.rollback()
            raise ConflictError("A channel hook with this name already exists") from exc
        db.refresh(row)
        return ChannelService._to_hook(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[ChannelHookResponse]:
        rows = (
            db.query(ChannelHook)
            .filter(ChannelHook.organization_id == organization_id)
            .order_by(ChannelHook.created_at.desc())
            .all()
        )
        return [ChannelService._to_hook(r) for r in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, hook_id: UUID) -> ChannelHookResponse:
        return ChannelService._to_hook(ChannelService._get_or_404(db, organization_id, hook_id))

    @staticmethod
    def update(
        db: Session, organization_id: UUID, hook_id: UUID, payload: ChannelHookUpdate
    ) -> ChannelHookResponse:
        row = ChannelService._get_or_404(db, organization_id, hook_id)
        data = payload.model_dump(exclude_unset=True)
        if "agent_id" in data:
            ChannelService._assert_agent(db, organization_id, data["agent_id"])
            row.agent_id = data["agent_id"]
        if "conversation_id" in data:
            ChannelService._assert_conversation(db, organization_id, data["conversation_id"])
            row.conversation_id = data["conversation_id"]
        if "name" in data and data["name"] is not None:
            row.name = data["name"].strip()
        if "enabled" in data and data["enabled"] is not None:
            row.enabled = data["enabled"]
        if "config" in data and data["config"] is not None:
            row.config = payload.config.model_dump(by_alias=False) if payload.config else {}
        if row.enabled and row.kind == "slack":
            cfg = row.config or {}
            if not (cfg.get("bot_token_ref") or cfg.get("botTokenRef")):
                raise ValidationError("enabled Slack hooks require config.botTokenRef")
        db.commit()
        db.refresh(row)
        return ChannelService._to_hook(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, hook_id: UUID) -> None:
        row = ChannelService._get_or_404(db, organization_id, hook_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def list_deliveries(
        db: Session, organization_id: UUID, hook_id: Optional[UUID] = None, limit: int = 50
    ) -> List[ChannelDeliveryResponse]:
        query = db.query(ChannelDelivery).filter(ChannelDelivery.organization_id == organization_id)
        if hook_id is not None:
            query = query.filter(ChannelDelivery.channel_hook_id == hook_id)
        rows = query.order_by(ChannelDelivery.id.desc()).limit(min(max(limit, 1), 200)).all()
        return [ChannelService._to_delivery(r) for r in rows]

    @staticmethod
    def deliver(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        hook_id: UUID,
        payload: ChannelDeliverRequest,
        *,
        client=None,
    ) -> ChannelDeliveryResponse:
        hook = ChannelService._get_or_404(db, organization_id, hook_id)
        if not hook.enabled:
            delivery = ChannelService._record(
                db,
                organization_id,
                user_id,
                hook,
                payload,
                OutboundResult(status="skipped", detail={"reason": "hook_disabled"}),
            )
            return ChannelService._to_delivery(delivery)

        config = ChannelHookConfig.model_validate(hook.config or {})
        result = ChannelService._dispatch(db, organization_id, hook.kind, config, payload.text, client=client)
        delivery = ChannelService._record(db, organization_id, user_id, hook, payload, result)
        hook.last_delivery_at = datetime.now(timezone.utc)
        hook.last_delivery_status = result.status
        db.commit()
        db.refresh(delivery)
        return ChannelService._to_delivery(delivery)

    @staticmethod
    def deliver_for_conversation(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        conversation: Conversation,
        text: str,
        *,
        message_id: Optional[int] = None,
        agent_id: Optional[UUID] = None,
        client=None,
    ) -> Optional[ChannelDeliveryResponse]:
        """Deliver via conversation.channel_hook_id or the agent's SlackConfig."""
        if conversation.channel_hook_id:
            return ChannelService.deliver(
                db,
                organization_id,
                user_id,
                conversation.channel_hook_id,
                ChannelDeliverRequest(
                    text=text,
                    conversation_id=conversation.id,
                    message_id=message_id,
                    agent_id=agent_id or conversation.agent_id,
                ),
                client=client,
            )
        agent_key = agent_id or conversation.agent_id
        if not agent_key:
            return None
        agent = (
            db.query(Agent)
            .filter(Agent.id == agent_key, Agent.organization_id == organization_id)
            .first()
        )
        if not agent:
            return None
        slack = agent.slack if isinstance(agent.slack, dict) else {}
        outbound = agent.outbound_policy if isinstance(agent.outbound_policy, dict) else {}
        allow = outbound.get("allow_slack") if "allow_slack" in outbound else outbound.get("allowSlack")
        enabled = slack.get("enabled")
        if not enabled or allow is False:
            return None
        config = ChannelHookConfig.model_validate(
            {
                "channel_id": slack.get("channel_id") or slack.get("channelId"),
                "bot_token_ref": slack.get("bot_token_ref") or slack.get("botTokenRef"),
                "signing_secret_ref": slack.get("signing_secret_ref") or slack.get("signingSecretRef"),
            }
        )
        if not config.bot_token_ref or not config.channel_id:
            return None
        result = ChannelService._dispatch(db, organization_id, "slack", config, text, client=client)
        # Agent SlackConfig path: no persisted hook row; still audit the delivery.
        delivery = ChannelDelivery(
            organization_id=organization_id,
            channel_hook_id=None,
            conversation_id=conversation.id,
            message_id=message_id,
            agent_id=agent.id,
            kind="slack",
            status=result.status,
            target_ref=result.target_ref,
            detail={**(result.detail or {}), "source": "agent_slack", "agentName": agent.name},
            created_by=user_id,
        )
        db.add(delivery)
        db.commit()
        db.refresh(delivery)
        return ChannelService._to_delivery(delivery)

    #---------------------------------
    # Internals
    #---------------------------------
    @staticmethod
    def _dispatch(
        db: Session,
        organization_id: UUID,
        kind: str,
        config: ChannelHookConfig,
        text: str,
        *,
        client=None,
    ) -> OutboundResult:
        if kind == "webhook":
            if not config.webhook_url:
                return OutboundResult(status="skipped", detail={"reason": "missing_webhook_url"})
            secret = resolve_vault_ref(db, organization_id, config.webhook_secret_ref)
            return post_webhook(url=config.webhook_url, text=text, secret=secret, client=client)

        token = resolve_vault_ref(db, organization_id, config.bot_token_ref)
        if not token:
            return OutboundResult(status="failed", detail={"reason": "vault_token_unresolved"})
        if not config.channel_id:
            return OutboundResult(status="skipped", detail={"reason": "missing_channel_id"})
        return post_slack_message(
            bot_token=token,
            channel_id=config.channel_id,
            text=text,
            username=config.username,
            client=client,
        )

    @staticmethod
    def _record(
        db: Session,
        organization_id: UUID,
        user_id: UUID,
        hook: ChannelHook,
        payload: ChannelDeliverRequest,
        result: OutboundResult,
    ) -> ChannelDelivery:
        delivery = ChannelDelivery(
            organization_id=organization_id,
            channel_hook_id=hook.id,
            conversation_id=payload.conversation_id or hook.conversation_id,
            message_id=payload.message_id,
            agent_id=payload.agent_id or hook.agent_id,
            kind=hook.kind,
            status=result.status,
            target_ref=result.target_ref,
            detail=result.detail or {},
            created_by=user_id,
        )
        db.add(delivery)
        db.commit()
        db.refresh(delivery)
        return delivery

    @staticmethod
    def _get_or_404(db: Session, organization_id: UUID, hook_id: UUID) -> ChannelHook:
        row = (
            db.query(ChannelHook)
            .filter(ChannelHook.id == hook_id, ChannelHook.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Channel hook not found")
        return row

    @staticmethod
    def _assert_agent(db: Session, organization_id: UUID, agent_id: Optional[UUID]) -> None:
        if agent_id is None:
            return
        exists = (
            db.query(Agent.id)
            .filter(Agent.id == agent_id, Agent.organization_id == organization_id)
            .first()
        )
        if not exists:
            raise NotFoundError("Agent not found")

    @staticmethod
    def _assert_conversation(db: Session, organization_id: UUID, conversation_id: Optional[UUID]) -> None:
        if conversation_id is None:
            return
        exists = (
            db.query(Conversation.id)
            .filter(Conversation.id == conversation_id, Conversation.organization_id == organization_id)
            .first()
        )
        if not exists:
            raise NotFoundError("Conversation not found")

    @staticmethod
    def _to_hook(row: ChannelHook) -> ChannelHookResponse:
        return ChannelHookResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            kind=row.kind,
            enabled=row.enabled,
            agent_id=row.agent_id,
            conversation_id=row.conversation_id,
            config=ChannelHookConfig.model_validate(row.config or {}),
            last_delivery_at=row.last_delivery_at,
            last_delivery_status=row.last_delivery_status,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_delivery(row: ChannelDelivery) -> ChannelDeliveryResponse:
        return ChannelDeliveryResponse(
            id=row.id,
            organization_id=row.organization_id,
            channel_hook_id=row.channel_hook_id,
            conversation_id=row.conversation_id,
            message_id=row.message_id,
            agent_id=row.agent_id,
            kind=row.kind,
            status=row.status,
            target_ref=row.target_ref,
            detail=row.detail or {},
            created_at=row.created_at,
        )

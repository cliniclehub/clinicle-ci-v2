"""
Central registry for all SQLAlchemy models.
Import this module to ensure all models are registered with SQLAlchemy.
"""

from app.v1.agents.model import Agent, AgentRevision
from app.v1.auth.model import (
    EmailVerificationCode,
    LoginAttempt,
    PasswordHistory,
    PasswordResetCode,
    PhoneVerificationRecord,
    RefreshToken,
    UserOAuthIdentity,
)
from app.v1.automation.model import AutomationRun, AutomationSchedule
from app.v1.bot_builder.model import (
    BotBuilderArtifact,
    BotBuilderAuditEvent,
    BotBuilderBotConfig,
    BotBuilderCatalogProposal,
    BotBuilderCatalogSnapshot,
    BotBuilderPolicy,
    BotBuilderPublication,
    BotBuilderRun,
    BotBuilderSemanticDefinition,
    BotBuilderSqlConnector,
    BotBuilderSqlMappingApproval,
    BotBuilderSqlMappingSet,
    BotBuilderTemplate,
    BotBuilderTool,
)
from app.v1.channels.model import ChannelDelivery, ChannelHook
from app.v1.companion.model import CompanionCommand, CompanionDevice
from app.v1.computer.model import ComputerArtifact, ComputerSession
from app.v1.conversations.model import Conversation, ConversationMessage
from app.v1.cron_jobs.model import CronJobRun, CronJobSetting
from app.v1.data_protection.model import DataProtectionAuditEvent, DataProtectionPolicy
from app.v1.email_engine.model import EmailLog, EmailQueue
from app.v1.email_templates.model import EmailTemplate
from app.v1.filters.model import SavedFilter
from app.v1.intelligence_insights.model import (
    IntelligenceAlertRule,
    IntelligenceTrace,
    IntelligenceUsageEvent,
)
from app.v1.intelligence_settings.model import IntelligenceSettings
from app.v1.intelligence_teams.model import IntelligenceTeam, IntelligenceTeamAgent, IntelligenceTeamMember
from app.v1.knowledge_base.model import KnowledgeBase, KnowledgeChunk, KnowledgeDocument
from app.v1.media.media_asset_model import MediaAsset
from app.v1.meetings.model import Meeting
from app.v1.memory.model import MemoryEntry
from app.v1.notifications.model import (
    NotificationDelivery,
    NotificationRuleDefinition,
    NotificationSchedule,
)
from app.v1.org_graph.model import (
    OrgGraphAuthApply,
    OrgGraphEdge,
    OrgGraphLayout,
    OrgGraphNode,
    OrgGraphOrchestrator,
)
from app.v1.organizations.model import Organization
from app.v1.pending_edits.model import PendingEdit
from app.v1.published_apps.model import PublishedApp
from app.v1.intelligence_files.model import IntelligenceFile
from app.v1.calendar_calls.model import CalendarCall
from app.v1.review_queue.model import ReviewQueueItem
from app.v1.roles.model import Permission, Role, RolePermission, UserRole
from app.v1.skills.model import AgentSkill, Skill
from app.v1.task_board.model import TaskBoardItem
from app.v1.tool_approvals.model import ToolApproval
from app.v1.users.model import User
from app.v1.workflows.model import Workflow, WorkflowRun
from app.v1.worktrees.model import Worktree

__all__ = [
    "Organization",
    "User",
    "Role",
    "UserRole",
    "Permission",
    "RolePermission",
    "UserOAuthIdentity",
    "EmailVerificationCode",
    "PasswordResetCode",
    "RefreshToken",
    "PasswordHistory",
    "LoginAttempt",
    "PhoneVerificationRecord",
    "SavedFilter",
    "KnowledgeBase",
    "KnowledgeDocument",
    "KnowledgeChunk",
    "DataProtectionPolicy",
    "DataProtectionAuditEvent",
    "Agent",
    "AgentRevision",
    "AutomationSchedule",
    "AutomationRun",
    "IntelligenceUsageEvent",
    "IntelligenceAlertRule",
    "IntelligenceTrace",
    "Conversation",
    "ConversationMessage",
    "Workflow",
    "WorkflowRun",
    "MemoryEntry",
    "Skill",
    "AgentSkill",
    "IntelligenceTeam",
    "IntelligenceTeamMember",
    "IntelligenceTeamAgent",
    "OrgGraphNode",
    "OrgGraphEdge",
    "OrgGraphAuthApply",
    "OrgGraphLayout",
    "OrgGraphOrchestrator",
    "PublishedApp",
    "IntelligenceFile",
    "CalendarCall",
    "Meeting",
    "TaskBoardItem",
    "ReviewQueueItem",
    "ToolApproval",
    "PendingEdit",
    "Worktree",
    "BotBuilderArtifact",
    "BotBuilderAuditEvent",
    "BotBuilderBotConfig",
    "BotBuilderCatalogProposal",
    "BotBuilderCatalogSnapshot",
    "BotBuilderPolicy",
    "BotBuilderPublication",
    "BotBuilderRun",
    "BotBuilderSemanticDefinition",
    "BotBuilderSqlConnector",
    "BotBuilderSqlMappingApproval",
    "BotBuilderSqlMappingSet",
    "BotBuilderTemplate",
    "BotBuilderTool",
    "IntelligenceSettings",
    "ComputerSession",
    "ComputerArtifact",
    "CompanionCommand",
    "CompanionDevice",
    "ChannelHook",
    "ChannelDelivery",
    "EmailQueue",
    "EmailLog",
    "EmailTemplate",
    "CronJobRun",
    "CronJobSetting",
    "NotificationRuleDefinition",
    "NotificationSchedule",
    "NotificationDelivery",
    "MediaAsset",
]

from fastapi import APIRouter

from .agents.routes import router as agents_router
from .auth.auth_admin_routes import router as auth_admin_router
from .auth.auth_me_routes import router as auth_me_router
from .auth.auth_public_routes import router as auth_public_router
from .auth.oauth_routes import router as oauth_router
from .automation.routes import router as automation_router
from .bot_builder.routes import router as bot_builder_router
from .channels.routes import router as channels_router
from .companion.routes import router as companion_router
from .computer.routes import router as computer_router
from .conversations.routes import router as conversations_router
from .cron_jobs.routes import router as cron_jobs_router
from .data_protection.routes import router as data_protection_router
from .debug.routes import router as debug_router
from .email_engine.routes import router as email_engine_router
from .email_templates.routes import router as email_templates_router
from .filters.routes import router as filters_router
from .intelligence_insights.routes import router as insights_router
from .intelligence_settings.routes import router as intelligence_settings_router
from .intelligence_teams.routes import router as intelligence_teams_router
from .knowledge_base.routes import router as knowledge_base_router
from .media.routes import router as media_router
from .meetings.routes import router as meetings_router
from .memory.routes import router as memory_router
from .notifications.routes import router as notifications_router
from .org_graph.routes import router as org_graph_router
from .organizations.routes import router as organizations_router
from .orchestrator.routes import router as orchestrator_router
from .pending_edits.routes import router as pending_edits_router
from .published_apps.routes import router as published_apps_router
from .intelligence_files.routes import router as intelligence_files_router
from .calendar_calls.routes import router as calendar_calls_router
from .review_queue.routes import router as review_queue_router
from .roles.routes import router as roles_router
from .skills.routes import router as skills_router
from .system_status.routes import router as system_status_router
from .task_board.routes import router as task_board_router
from .tool_approvals.routes import router as tool_approvals_router
from .users.users_me_routes import router as users_me_router
from .users.users_org_routes import router as users_org_router
from .users.users_platform_routes import router as users_platform_router
from .workflows.routes import router as workflows_router
from .worktrees.routes import router as worktrees_router
from app.intelligence_runtime.routes import router as intelligence_runtime_router

router = APIRouter(prefix="/v1")

router.include_router(auth_public_router)
router.include_router(auth_admin_router)
router.include_router(auth_me_router)
router.include_router(oauth_router)

router.include_router(organizations_router)

router.include_router(users_platform_router)
router.include_router(users_org_router)
router.include_router(users_me_router)
router.include_router(roles_router)

router.include_router(filters_router)
router.include_router(knowledge_base_router)
router.include_router(data_protection_router)
router.include_router(agents_router)
router.include_router(automation_router)
router.include_router(insights_router)
router.include_router(conversations_router)
router.include_router(channels_router)
router.include_router(intelligence_runtime_router)
router.include_router(tool_approvals_router)
router.include_router(workflows_router)
router.include_router(memory_router)
router.include_router(skills_router)
router.include_router(intelligence_teams_router)
router.include_router(org_graph_router)
router.include_router(orchestrator_router)
router.include_router(published_apps_router)
router.include_router(intelligence_files_router)
router.include_router(calendar_calls_router)
router.include_router(meetings_router)
router.include_router(task_board_router)
router.include_router(review_queue_router)
router.include_router(pending_edits_router)
router.include_router(worktrees_router)
router.include_router(bot_builder_router)
router.include_router(intelligence_settings_router)
router.include_router(computer_router)
router.include_router(companion_router)
router.include_router(system_status_router)
router.include_router(email_templates_router)
router.include_router(email_engine_router)
router.include_router(notifications_router)
router.include_router(media_router)
router.include_router(debug_router)
router.include_router(cron_jobs_router)

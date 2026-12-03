/** Canonical permission keys (mirrors backend catalog). */

export const PLATFORM_ORGANIZATIONS_READ = "platform.organizations.read"
export const PLATFORM_ORGANIZATIONS_WRITE = "platform.organizations.write"
export const PLATFORM_USERS_READ = "platform.users.read"
export const PLATFORM_USERS_WRITE = "platform.users.write"
export const PLATFORM_SETTINGS_MANAGE = "platform.settings.manage"

export const ORG_USERS_READ = "org.users.read"
export const ORG_USERS_WRITE = "org.users.write"
export const ORG_SETTINGS_MANAGE = "org.settings.manage"
export const ORG_CONFIGURATIONS_MANAGE = "org.configurations.manage"
export const ORG_MEDIA_MANAGE = "org.media.manage"
export const ORG_EMAIL_MANAGE = "org.email.manage"
export const ORG_NOTIFICATIONS_MANAGE = "org.notifications.manage"
export const ORG_KNOWLEDGE_BASE_READ = "org.knowledge_base.read"
export const ORG_KNOWLEDGE_BASE_WRITE = "org.knowledge_base.write"
export const ORG_DATA_PROTECTION_READ = "org.data_protection.read"
export const ORG_DATA_PROTECTION_WRITE = "org.data_protection.write"
export const ORG_AGENTS_READ = "org.agents.read"
export const ORG_AGENTS_WRITE = "org.agents.write"
export const ORG_AUTOMATION_READ = "org.automation.read"
export const ORG_AUTOMATION_WRITE = "org.automation.write"
export const ORG_INSIGHTS_READ = "org.insights.read"
export const ORG_INSIGHTS_WRITE = "org.insights.write"
export const ORG_CONVERSATIONS_READ = "org.conversations.read"
export const ORG_CONVERSATIONS_WRITE = "org.conversations.write"
export const ORG_WORKFLOWS_READ = "org.workflows.read"
export const ORG_WORKFLOWS_WRITE = "org.workflows.write"
export const ORG_INTELLIGENCE_READ = "org.intelligence.read"
export const ORG_INTELLIGENCE_WRITE = "org.intelligence.write"

export const ORG_PERMISSION_CATALOG = [
  {
    key: ORG_USERS_READ,
    label: "View organization users",
  },
  {
    key: ORG_USERS_WRITE,
    label: "Manage organization users",
  },
  {
    key: ORG_SETTINGS_MANAGE,
    label: "Manage site settings",
  },
  {
    key: ORG_CONFIGURATIONS_MANAGE,
    label: "Manage configurations",
  },
  {
    key: ORG_MEDIA_MANAGE,
    label: "Manage media",
  },
  {
    key: ORG_EMAIL_MANAGE,
    label: "Manage email",
  },
  {
    key: ORG_NOTIFICATIONS_MANAGE,
    label: "Manage notifications",
  },
  {
    key: ORG_KNOWLEDGE_BASE_READ,
    label: "View knowledge bases",
  },
  {
    key: ORG_KNOWLEDGE_BASE_WRITE,
    label: "Manage knowledge bases",
  },
  {
    key: ORG_DATA_PROTECTION_READ,
    label: "View data protection",
  },
  {
    key: ORG_DATA_PROTECTION_WRITE,
    label: "Manage data protection",
  },
  {
    key: ORG_AGENTS_READ,
    label: "View agents",
  },
  {
    key: ORG_AGENTS_WRITE,
    label: "Manage agents",
  },
  {
    key: ORG_AUTOMATION_READ,
    label: "View automation",
  },
  {
    key: ORG_AUTOMATION_WRITE,
    label: "Manage automation",
  },
  {
    key: ORG_INSIGHTS_READ,
    label: "View intelligence insights",
  },
  {
    key: ORG_INSIGHTS_WRITE,
    label: "Manage intelligence insights",
  },
  {
    key: ORG_CONVERSATIONS_READ,
    label: "View conversations",
  },
  {
    key: ORG_CONVERSATIONS_WRITE,
    label: "Manage conversations",
  },
  {
    key: ORG_WORKFLOWS_READ,
    label: "View workflows",
  },
  {
    key: ORG_WORKFLOWS_WRITE,
    label: "Manage workflows",
  },
  {
    key: ORG_INTELLIGENCE_READ,
    label: "View intelligence workspace",
  },
  {
    key: ORG_INTELLIGENCE_WRITE,
    label: "Manage intelligence workspace",
  },
] as const

/** Enrich permission DTOs for the Role Builder catalog UI. */
export function toPermissionCatalogItem(permission: {
  key: string
  label: string
  description?: string | null
  scope?: string
}) {
  const parts = permission.key.split(".")
  const domain = permission.scope || parts[0] || "org"
  const resource = parts[1] || "general"
  const action = parts[2] || "manage"
  const riskLevel =
    permission.key.endsWith(".write") || permission.key.endsWith(".manage")
      ? permission.key.includes("users") || permission.key.includes("organizations")
        ? "high"
        : "elevated"
      : "normal"
  return {
    key: permission.key,
    label: permission.label,
    description: permission.description ?? null,
    domain,
    resource,
    action,
    riskLevel: riskLevel as "normal" | "elevated" | "high",
  }
}

export type PermissionKey = (typeof ORG_PERMISSION_CATALOG)[number]["key"] | string

export function hasPermission(
  permissions: readonly string[] | undefined | null,
  key: string
): boolean {
  return Boolean(permissions?.includes(key))
}

export function hasAnyPermission(
  permissions: readonly string[] | undefined | null,
  keys: readonly string[]
): boolean {
  return keys.some((key) => hasPermission(permissions, key))
}

/** Prefer permission-based landing when available. */
export function getPermissionLandingPage(permissions: readonly string[]): string {
  if (hasPermission(permissions, PLATFORM_ORGANIZATIONS_READ)) {
    return "/platform-organizations"
  }
  if (hasPermission(permissions, PLATFORM_USERS_READ)) {
    return "/platform-users"
  }
  if (hasPermission(permissions, ORG_USERS_READ)) {
    return "/organization-users"
  }
  if (hasPermission(permissions, ORG_SETTINGS_MANAGE)) {
    return "/organization-settings"
  }
  if (hasPermission(permissions, ORG_EMAIL_MANAGE)) {
    return "/organization-email-manager"
  }
  if (hasAnyPermission(permissions, [
    ORG_MEDIA_MANAGE,
    ORG_CONFIGURATIONS_MANAGE,
    ORG_NOTIFICATIONS_MANAGE,
  ])) {
    return "/dashboard-org-admin"
  }
  return "/dashboard"
}

"use client"

import { ArtifactsTab } from "@/components/bot-builder/artifacts-tab"
import { AuditTab } from "@/components/bot-builder/audit-tab"
import { BotsTab } from "@/components/bot-builder/bots-tab"
import { CatalogTab } from "@/components/bot-builder/catalog-tab"
import { MeaningTab } from "@/components/bot-builder/meaning-tab"
import { PolicyTab } from "@/components/bot-builder/policy-tab"
import { RunsTab } from "@/components/bot-builder/runs-tab"
import { SqlTab } from "@/components/bot-builder/sql-tab"
import { TeamsTab } from "@/components/bot-builder/teams-tab"
import { TemplatesTab } from "@/components/bot-builder/templates-tab"
import { ToolsTab } from "@/components/bot-builder/tools-tab"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useRoles } from "@/lib/contexts/role-context"
import { ORG_INTELLIGENCE_WRITE, hasPermission } from "@/lib/types/permission-schema"
import { effectiveRoleKeys } from "@/lib/utils/role-implications"

const TABS = [
  { value: "bots", label: "Bots" },
  { value: "sql", label: "SQL" },
  { value: "catalog", label: "Catalog" },
  { value: "meaning", label: "Meaning" },
  { value: "tools", label: "Tools" },
  { value: "teams", label: "Teams" },
  { value: "runs", label: "Runs" },
  { value: "audit", label: "Audit" },
  { value: "templates", label: "Templates" },
  { value: "policy", label: "Policy" },
  { value: "artifacts", label: "Legacy artifacts" },
] as const

export function BotBuilderPage() {
  const { permissions, roles } = useRoles()
  const canWrite = hasPermission(permissions, ORG_INTELLIGENCE_WRITE)
  const canManage = effectiveRoleKeys(roles).includes("org_admin")

  return (
    <div className="flex-1 space-y-4 p-8 pt-6">
      <div>
        <h2 className="text-3xl font-bold tracking-tight">Bot builder</h2>
        <p className="text-sm text-muted-foreground mt-1">
          Typed engines for bots, SQL connections, catalog proposals, semantic meaning, tools, teams, runs, audit,
          templates and builder policy. Legacy free-form artifacts remain under the last tab.
        </p>
      </div>

      <Tabs defaultValue="bots">
        <TabsList className="flex h-auto flex-wrap">
          {TABS.map((tab) => (
            <TabsTrigger key={tab.value} value={tab.value}>
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="bots" className="mt-4">
          <BotsTab canWrite={canWrite} canManage={canManage} />
        </TabsContent>
        <TabsContent value="sql" className="mt-4">
          <SqlTab canWrite={canWrite} canManage={canManage} />
        </TabsContent>
        <TabsContent value="catalog" className="mt-4">
          <CatalogTab canWrite={canWrite} />
        </TabsContent>
        <TabsContent value="meaning" className="mt-4">
          <MeaningTab canWrite={canWrite} canManage={canManage} />
        </TabsContent>
        <TabsContent value="tools" className="mt-4">
          <ToolsTab canWrite={canWrite} canManage={canManage} />
        </TabsContent>
        <TabsContent value="teams" className="mt-4">
          <TeamsTab />
        </TabsContent>
        <TabsContent value="runs" className="mt-4">
          <RunsTab />
        </TabsContent>
        <TabsContent value="audit" className="mt-4">
          <AuditTab />
        </TabsContent>
        <TabsContent value="templates" className="mt-4">
          <TemplatesTab canManage={canManage} />
        </TabsContent>
        <TabsContent value="policy" className="mt-4">
          <PolicyTab onChanged={() => undefined} />
        </TabsContent>
        <TabsContent value="artifacts" className="mt-4">
          <ArtifactsTab />
        </TabsContent>
      </Tabs>
    </div>
  )
}

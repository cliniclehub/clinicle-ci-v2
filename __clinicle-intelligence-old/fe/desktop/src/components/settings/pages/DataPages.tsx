import { t } from "@/lib/i18n";
import { ActivitySection } from "../../ActivitySection";
import { usePersonOpen } from "../../access/access-nav";
import { DelegationsSection } from "../../access/DelegationsSection";
import { DepartmentRequestsSection } from "../../access/DepartmentRequestsSection";
import { PersonPermissionsPage } from "../../access/PersonPermissionsPage";
import { AdminOnly } from "../../AdminOnly";
import { ClinicConversationsSection } from "../../clinic/ClinicConversationsSection";
import { AttachmentStorageSettings } from "../../AttachmentStorageSettings";
import { AccessOverview } from "../../bot-access/AccessOverview";
import { BotBuilder } from "../../bot-builder/BotBuilder";
import { CompanyBackupSettings } from "../../CompanyBackupSettings";
import { DatabaseConnectionsSettings } from "../../DatabaseConnectionsSettings";
import { DataRoomSettings } from "../../DataRoomSettings";
import { AccountsSection } from "../../clinic/AccountsSection";
import { ClinicRulesSection } from "../../clinic/ClinicRulesSection";
import { OwnerMissingNotice } from "../../clinic/OwnerMissingNotice";
import { DepartmentPeopleSection } from "../../DepartmentPeopleSection";
import { peopleHere, useViewer } from "../../../lib/viewer";
import { ImportSettings } from "../../ImportSettings";
import { KnowledgeBasesOverview } from "../../KnowledgeBasesOverview";
import { PeopleSection } from "../../PeopleSection";
import { DocumentEngineSettings } from "../../DocumentEngineSettings";
import { SettingsGroup, SettingsRows } from "../../SettingsPrimitives";
import { SupportLogSection } from "../../SupportLogSection";
import { ThreadCleanupSettings } from "../../ThreadCleanupSettings";
import { UsageSection } from "../../UsageSection";
import { VaultSettings } from "../../VaultSettings";
import { WorkspaceBackupSettings } from "../../WorkspaceBackupSettings";
import { WorkspacesSection } from "../../WorkspacesSection";
import { useSettingsShell } from "../settings-shell";
import { MoveSection } from "./PlacePages";

export function VaultPage() {
  return <div data-settings-block="saved" className="flex flex-col gap-6"><VaultSettings /></div>;
}

export function SpendingPage() {
  return <div data-settings-block="summary" className="flex flex-col gap-6"><AdminOnly note="settings.adminOnly.usage"><UsageSection /></AdminOnly></div>;
}

export function ImportExportPage() {
  return <AdminOnly>
    <WorkspaceBackupSettings layout={({ importRow, exportRow }) => <>
      <SettingsGroup label={t("settings.data.bringIn")} block="bring-in">
        <ImportSettings>{importRow}</ImportSettings>
      </SettingsGroup>
      <SettingsGroup label={t("settings.data.takeOut")} block="take-out">
        <SettingsRows>{exportRow}</SettingsRows>
        <CompanyBackupSettings />
      </SettingsGroup>
      <MoveSection />
    </>} />
  </AdminOnly>;
}

export function DataPage() {
  const { ctx } = useSettingsShell();
  return <>
    <SettingsGroup label={t("settings.data.storage")} block="storage">
      <SettingsRows><AttachmentStorageSettings /></SettingsRows>
    </SettingsGroup>
    {ctx.advanced && (!ctx.clinic || ctx.owner) && <ThreadCleanupSettings />}
    {ctx.clinic && ctx.admin && ctx.conversationsPrivate && <ClinicConversationsSection />}
    {(!ctx.desktop || ctx.clinic) && ctx.admin && <ActivitySection />}
    {ctx.clinic && <SupportLogSection />}
  </>;
}

/** An admin's People: a clinic server's accounts and rules, or the sign-in lists elsewhere; a head of department sees only
 * the departments they head. */
export function PeoplePage() {
  const { ctx } = useSettingsShell();
  const clinic = peopleHere(useViewer());
  const person = usePersonOpen();
  if (clinic && person) return <PersonPermissionsPage id={person} key={person} />;
  return <>
    <OwnerMissingNotice />
    <DelegationsSection />
    <DepartmentRequestsSection />
    <ClinicRulesSection />
    {clinic
      ? ctx.admin && <AccountsSection />
      : ctx.admin && !ctx.desktop && !ctx.cloud && <SettingsGroup label={t("settings.people.members")} block="members"><PeopleSection /></SettingsGroup>}
    <DepartmentPeopleSection showAccess={ctx.team || !clinic} />
    {ctx.admin && ctx.team && <SettingsGroup label={t("settings.section.botAccess")} block="bot-access"
      footnote={!ctx.desktop ? t("settings.people.activityIn") : undefined}><AccessOverview /></SettingsGroup>}
  </>;
}

/** An admin's every Knowledge Base; a department's manager sees only their departments' bots (the server lists them). */
export function KnowledgePage() {
  const { ctx } = useSettingsShell();
  return ctx.manager ? <>
    <AdminOnly><DataRoomSettings /><DocumentEngineSettings /></AdminOnly>
    <KnowledgeBasesOverview />
  </> : <AdminOnly><DataRoomSettings /><DocumentEngineSettings /><KnowledgeBasesOverview /></AdminOnly>;
}

/** The databases agents may load by a saved name; the password stays on the server. */
export function DatabasesPage() {
  return <AdminOnly><DatabaseConnectionsSettings /></AdminOnly>;
}

/** V1's Bot Builder: which capabilities, mappings and audience each bot may use, published by an admin. Its SQL Server tab
 * links to Databases, where the connections are kept. */
export function BotBuilderPage() {
  const { go } = useSettingsShell();
  return <AdminOnly><BotBuilder onOpenDatabases={() => go("databases", "sql-server")} /></AdminOnly>;
}

export function InstallationsPage() {
  return <WorkspacesSection />;
}

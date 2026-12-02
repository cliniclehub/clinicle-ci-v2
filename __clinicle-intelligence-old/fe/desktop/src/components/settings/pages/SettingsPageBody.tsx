import type { SettingsPageId } from "../settings-index";
import { AccountPage, PlanPage } from "./AccountPages";
import { AppPage, AppearancePage, GeneralPage } from "./AppPages";
import { BotBuilderPage, DatabasesPage, DataPage, ImportExportPage, InstallationsPage, KnowledgePage, PeoplePage, SpendingPage, VaultPage } from "./DataPages";
import { RolesPage } from "../../access/RolesPage";
import { LicensingPage } from "./LicensingPage";
import { PhonePage } from "./PhonePage";
import { AiPage, BotsPage, DesktopsPage, OverviewPage } from "./PlacePages";

const PAGES: Record<SettingsPageId, () => React.ReactNode> = {
  overview: OverviewPage,
  phone: PhonePage,
  ai: AiPage,
  bots: BotsPage,
  desktops: DesktopsPage,
  vault: VaultPage,
  usage: SpendingPage,
  transfer: ImportExportPage,
  data: DataPage,
  people: PeoplePage,
  roles: RolesPage,
  knowledge: KnowledgePage,
  databases: DatabasesPage,
  botBuilder: BotBuilderPage,
  installations: InstallationsPage,
  licensing: LicensingPage,
  account: AccountPage,
  plan: PlanPage,
  app: AppPage,
  general: GeneralPage,
  appearance: AppearancePage,
};

export function SettingsPageBody({ page }: { page: SettingsPageId }) {
  const Page = PAGES[page];
  return <Page />;
}

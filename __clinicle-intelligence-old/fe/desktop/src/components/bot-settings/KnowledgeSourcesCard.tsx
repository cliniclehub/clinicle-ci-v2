import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useStore, type Bot } from "@/state/store";
import { hasKnowledgeSource } from "../../../../../be/ai/shared/knowledge-sources";
import { Switch } from "../SettingsPrimitives";

/** The shared sources this agent may read besides its own Knowledge Base. Only an admin grants them. */
export function KnowledgeSourcesCard({ bot, patch }: { bot: Bot; patch: (patch: { knowledgeSources: Array<"drive"> }) => void }) {
  const { state } = useStore();
  const admin = useOwnerOrAdmin();
  if (admin !== true) return null;
  const available = state.config?.dataRoom?.configured === true;
  const on = hasKnowledgeSource(bot, "drive");
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl bg-card p-4" data-testid="access-knowledge-sources">
      <div>
        <div className="text-[15px] font-medium text-ink">{t("knowledgeSources.drive.title")}</div>
        <div className="mt-0.5 text-[13px] text-ink-secondary">{t(!available ? "knowledgeSources.drive.notSetUp" : on ? "knowledgeSources.drive.on" : "knowledgeSources.drive.off")}</div>
      </div>
      <Switch
        checked={on}
        aria-label={t("knowledgeSources.drive.switch")}
        // A grant kept while the Data Room is not set up still shows, and can still be removed.
        disabled={!available && !on}
        onClick={() => patch({ knowledgeSources: on ? [] : ["drive"] })}
        className="disabled:cursor-not-allowed"
      />
    </div>
  );
}

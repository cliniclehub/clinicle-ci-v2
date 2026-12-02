import { t } from "@/lib/i18n";

export function ComposerNotices({ agentRunsRestricted, dictationSecondsLeft }: { agentRunsRestricted: boolean; dictationSecondsLeft: number | null }) {
  return (
    <>
      {agentRunsRestricted && (
        <p role="status" className="pointer-events-auto mb-2 w-full rounded-lg border border-hairline bg-panel px-3 py-2 text-[13px] text-ink-secondary">
          {t("licensing.agentRunsRestricted")}
        </p>
      )}
      {dictationSecondsLeft !== null && (
        <div role="status" className="pointer-events-auto mb-2 w-full rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          {t("composer.dictation.capWarning", { seconds: dictationSecondsLeft })}
        </div>
      )}
    </>
  );
}

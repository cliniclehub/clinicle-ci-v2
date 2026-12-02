// The bar above the Accounts list while people are selected (spec §C-3.6).
import { t } from "@/lib/i18n";

export function BulkBar({ count, onChange, onClear }: { count: number; onChange: () => void; onClear: () => void }) {
  return (
    <div data-bulk-bar="" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-card px-4 py-2 text-[13px] text-ink">
      <span aria-live="polite">{t(count === 1 ? "access.bulk.selected.one" : "access.bulk.selected.other", { count })}</span>
      <span className="flex gap-2">
        <button type="button" onClick={onChange} className="ui-button ui-button-primary">{t("access.bulk.change")}</button>
        <button type="button" onClick={onClear} className="ui-button">{t("access.bulk.clear")}</button>
      </span>
    </div>
  );
}

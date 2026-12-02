// One handed-over approval as a line of a Settings card (SPEC-P6 D §3.11): who and what, the window, whether it is in effect,
// and the button that ends it when this account may end it.
import type { Delegation } from "../../../../../be/ai/shared/access";
import { formatLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

const when = (at: number) => new Date(at).toLocaleString(formatLocale());

export function DelegationRow({ row, line, action, busy, onEnd }: { row: Delegation; line: string; action: string; busy: boolean; onEnd: () => void }) {
  const state = row.state === "paused" ? t("access.delegations.state.paused", { name: row.from.name }) : t(`access.delegations.state.${row.state}` as LocaleKey);
  return (
    <li data-delegation={row.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-hairline/20 px-4 py-3 text-[13px] last:border-b-0">
      <span className="min-w-0">
        <span dir="auto" className="block break-words text-ink">{line}</span>
        <span className="block text-[12px] text-ink-secondary">
          {t(`access.delegations.what.${row.key}` as LocaleKey)} · {t("access.delegations.window", { from: when(row.startsAt), until: when(row.endsAt) })} · {state}
        </span>
      </span>
      {row.mayEnd && <button type="button" disabled={busy} onClick={onEnd} className="ui-button">{action}</button>}
    </li>
  );
}

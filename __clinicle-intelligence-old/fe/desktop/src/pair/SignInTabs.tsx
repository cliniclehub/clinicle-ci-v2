import type { KeyboardEvent, ReactNode } from "react";

import { isRtl } from "../lib/direction";
import { t } from "../lib/i18n";
import { nextTab, SIGN_IN_TABS, type SignInTab } from "./sign-in-tabs";

const TAB_LABEL = { password: "pair.tab.password", code: "pair.tab.code" } as const;

const tabId = (tab: SignInTab) => `signin-tab-${tab}`;
const panelId = (tab: SignInTab) => `signin-panel-${tab}`;

const segment = "min-h-11 flex-1 rounded-[10px] px-3 text-[14px] font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-accent/25";

/** "Password | Pairing code": a tab list with one tab in the tab order, moved through with the arrow keys, Home and End. */
export function SignInTabs({ tab, onTab, panel }: { tab: SignInTab; onTab: (tab: SignInTab) => void; panel: ReactNode }) {
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = nextTab(tab, event.key, isRtl(event.currentTarget));
    if (!next) return;
    event.preventDefault();
    onTab(next);
    document.getElementById(tabId(next))?.focus();
  }

  return (
    <div className="mt-5">
      <div role="tablist" aria-label={t("pair.methods")} onKeyDown={onKeyDown} className="flex gap-1 rounded-xl border border-hairline/50 bg-inset/60 p-1">
        {SIGN_IN_TABS.map((one) => (
          <button
            key={one}
            id={tabId(one)}
            type="button"
            role="tab"
            aria-selected={one === tab}
            aria-controls={one === tab ? panelId(one) : undefined}
            tabIndex={one === tab ? 0 : -1}
            onClick={() => onTab(one)}
            className={`${segment} ${one === tab ? "bg-panel text-accent-text shadow-sm" : "text-ink-secondary hover:text-ink"}`}
          >
            {t(TAB_LABEL[one])}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={panelId(tab)} aria-labelledby={tabId(tab)}>
        {panel}
      </div>
    </div>
  );
}

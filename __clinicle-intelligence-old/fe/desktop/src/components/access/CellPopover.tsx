// The pop-up on a box (spec §C-3.3, §C-3.10): where the state comes from, who changed it, and only the changes that are
// possible. A non-modal dialog: focus goes to its first button; Escape and Tab out close it and give focus back.
import { useEffect, useId, useRef } from "react";

import type { AccessScope } from "../../../../../be/ai/shared/access";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import type { LocaleKey } from "@/locales";
import type { Mode, Popup, PopupButton } from "./model";

const LABELS: Record<Mode, Record<PopupButton, LocaleKey>> = {
  person: { give: "access.pop.give", remove: "access.pop.remove", back: "access.pop.backToRoles", undo: "access.pop.undo", activity: "access.pop.activity", audience: "access.pop.audienceLink" },
  role: { give: "access.pop.roleGive", remove: "access.pop.roleRemove", back: "access.pop.backToRoles", undo: "access.pop.undo", activity: "access.pop.activity", audience: "access.pop.audienceLink" },
};
const BUTTON = "w-full cursor-pointer rounded-lg px-2.5 py-1.5 text-start text-[13px] text-ink hover:bg-ink/[0.06] focus-visible:outline-2 focus-visible:outline-focus";

export function CellPopover({ title, popup, mode, name, scope, left, top, onButton, onScope, onClose }: {
  title: string;
  popup: Popup;
  mode: Mode;
  /** The person's name, for the person's buttons. */
  name: string;
  /** The scope a role's box has now, when it has one. */
  scope?: AccessScope;
  left: number;
  top: number;
  onButton: (button: PopupButton) => void;
  onScope: (scope: AccessScope) => void;
  onClose: () => void;
}) {
  const id = useId();
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const first = dialog.current?.querySelector<HTMLElement>("button");
    (first ?? dialog.current)?.focus();
  }, []);
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    if (event.key !== "Tab") return;
    const controls = [...dialog.current!.querySelectorAll<HTMLElement>("button")];
    const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
    if (controls.length === 0 || document.activeElement === edge || document.activeElement === dialog.current) { event.preventDefault(); onClose(); }
  };
  return (
    <div ref={dialog} role="dialog" aria-labelledby={id} tabIndex={-1} onKeyDown={onKeyDown} data-access-popover=""
      style={{ left, top }} className="absolute z-20 w-[260px] rounded-xl border border-hairline/50 bg-menu p-3 text-[13px] leading-[18px] text-ink shadow-xl outline-none">
      <h3 id={id} className="font-semibold">{title}</h3>
      {popup.sentences.map((sentence) => <p key={sentence.key} className="mt-1.5 text-ink-secondary">{t(sentence.key, sentence.params)}</p>)}
      {popup.scopes && (
        <div role="group" aria-label={t("access.pop.scope")} className="mt-2 flex flex-col">
          <span className="px-2.5 text-[12px] text-ink-secondary">{t("access.pop.scope")}</span>
          {popup.scopes.map((one) => (
            <button key={one} type="button" aria-pressed={scope === one} onClick={() => onScope(one)} className={cn(BUTTON, scope === one && "font-medium text-accent-text")}>
              {t(`permissions.scope.${one}`)}
            </button>
          ))}
        </div>
      )}
      {popup.buttons.length > 0 && (
        <div className="mt-2 flex flex-col">
          {popup.buttons.map((button) => <button key={button} type="button" onClick={() => onButton(button)} className={BUTTON}>{t(LABELS[mode][button], { name })}</button>)}
        </div>
      )}
    </div>
  );
}

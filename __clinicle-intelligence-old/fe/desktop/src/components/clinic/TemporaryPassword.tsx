// A temporary password, shown once (spec D§3.5): it lives only in the props of this component, which the caller keeps in
// its own state until Done; it is never put in the store, browser storage, the URL or a log line.
import { Check, Copy, X } from "lucide-react";

import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";

export function TemporaryPassword({ name, password, onDone }: { name: string; password: string; onDone: () => void }) {
  const { state, copy } = useCopyFeedback(password);
  return (
    <div data-temporary-password="">
      <h2 className="text-[15px] font-semibold">{t("clinicPeople.tempTitle", { name })}</h2>
      <div className="mt-3 flex items-center gap-2 rounded-lg border border-hairline/40 bg-inset p-3">
        <code dir="ltr" className="min-w-0 flex-1 select-all break-all text-[14px] text-ink">{password}</code>
        <button type="button" onClick={copy} className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-control hover:text-ink">
          {state === "copied" ? <Check size={13} className="text-success" /> : state === "failed" ? <X size={13} className="text-danger" /> : <Copy size={13} />}
          {t(state === "copied" ? "people.copied" : state === "failed" ? "common.copyFailed" : "people.copy")}
        </button>
      </div>
      <p className="mt-3 text-[13px] leading-relaxed text-ink-secondary">{t("clinicPeople.tempBody", { name })}</p>
      <div className="mt-5 flex justify-end">
        <button type="button" onClick={onDone} className="rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-white">{t("common.done")}</button>
      </div>
    </div>
  );
}

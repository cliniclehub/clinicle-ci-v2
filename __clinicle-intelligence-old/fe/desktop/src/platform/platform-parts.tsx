// The platform page's pieces (PlatformHome.tsx): the reason dialog, the one-time temporary password card, a person's
// initials and a stat card. Same rules as the page: no app imports (only lib/ and hooks/), no store, no live stream.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, KeyRound, Loader2, X } from "lucide-react";

import { useModalDialog } from "@/hooks/use-modal-dialog";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { serverErrorText } from "@/lib/server-error";

/** The server's limits on a reason (be/ai/server/routes/platform.ts REASON_MIN / REASON_MAX), mirrored. */
export const REASON_MIN = 10;
export const REASON_MAX = 500;
/** What the server refuses inside a reason: control characters other than tab, newline and carriage return, and the
 * bidi embedding, override and isolate marks (U+202A–U+202E, U+2066–U+2069). */
const REFUSED_CHARACTER = /(?![\t\n\r])\p{Cc}|[\u202A-\u202E\u2066-\u2069]/u;
export const reasonHasRefusedCharacter = (reason: string): boolean => REFUSED_CHARACTER.test(reason);
export const reasonFits = (reason: string): boolean => {
  const length = reason.trim().length;
  return length >= REASON_MIN && length <= REASON_MAX && !reasonHasRefusedCharacter(reason);
};

/** A refusal reads in the app's words (its `serverError.*` errorKey), else the server's own sentence. Plain fetch: this page never loads the store. */
export async function call<T>(path: string, init?: { method: "POST" | "PATCH"; body?: unknown }): Promise<T> {
  const response = await fetch(path, {
    method: init?.method ?? "GET", credentials: "same-origin",
    ...(init?.body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : {}),
  });
  const body = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(serverErrorText(body, typeof body.error === "string" ? body.error : String(response.status)));
  return body;
}

export const BUTTON = "ui-button ui-button-md";
export const TABLE_BOX = "overflow-x-auto rounded-xl border border-hairline/40 bg-card";
export const TH = "border-b border-hairline/40 px-4 py-2.5 text-start text-[12px] font-medium text-ink-secondary";
export const TD = "px-4 py-2.5 align-top";
export const PRIMARY = "ui-button ui-button-md ui-button-primary";

/** A modal that asks why before an action: focus stays inside, Escape closes it (not while sending), the title labels
 * it. While it sends nothing in it is disabled (the reason is read-only, the buttons aria-disabled): disabling the
 * focused control would drop focus to the page, outside the trap. A refusal puts focus back in the reason. `onConfirm` gets the trimmed reason and throws the server's refusal, already in the app's words. */
export function ReasonDialog({ marker, icon, title, effects, confirmLabel, onConfirm, onClose }: {
  /** The data attribute the dialog carries (`data-platform-confirm` / `data-platform-confirm-reset`). */
  marker: string;
  icon: ReactNode;
  title: string;
  effects: string[];
  confirmLabel: string;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const hintId = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  useModalDialog(dialog, () => { if (!busyRef.current) onClose(); });
  useEffect(() => { field.current?.focus(); }, []);

  const length = reason.trim().length;
  const refused = reasonHasRefusedCharacter(reason);
  const fits = reasonFits(reason);
  const submit = async () => {
    if (!fits || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await onConfirm(reason.trim());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      busyRef.current = false;
      setBusy(false);
      field.current?.focus();
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-4 sm:items-center">
      <div ref={dialog} {...{ [marker]: "" }} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={bodyId} tabIndex={-1}
        className="max-h-full w-full max-w-[480px] overflow-y-auto rounded-2xl border border-hairline/50 bg-panel text-ink shadow-2xl focus:outline-none">
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <div className="flex items-start gap-3 p-5 pb-0">
            <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent-text">{icon}</span>
            <div className="min-w-0 flex-1 pt-0.5">
              <h2 id={titleId} className="text-[16px] font-semibold leading-6">{title}</h2>
              <ul id={bodyId} className="mt-2 flex flex-col gap-1.5 text-[13px] leading-5 text-ink-secondary">
                {effects.map((effect) => (
                  <li key={effect} className="flex gap-2"><span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-ink-tertiary" />{effect}</li>
                ))}
              </ul>
            </div>
          </div>
          <div className="px-5 pt-5">
            <div className="flex items-baseline justify-between gap-3">
              <label htmlFor={`${titleId}-reason`} className="text-[13px] font-medium text-ink">{t("platformHome.reason")}</label>
              <span data-platform-reason-count="" aria-hidden className={`text-[12px] tabular-nums ${length > REASON_MAX ? "text-danger" : "text-ink-tertiary"}`}>
                {t("platformHome.reasonCount", { count: length, max: REASON_MAX })}
              </span>
            </div>
            <textarea id={`${titleId}-reason`} ref={field} data-platform-reason="" value={reason} rows={4} required readOnly={busy} aria-describedby={hintId}
              aria-invalid={length > REASON_MAX || refused || undefined} dir="auto"
              onChange={(event) => setReason(event.target.value)}
              className="mt-1.5 block w-full resize-y rounded-lg border border-hairline/60 bg-inset px-3 py-2 text-[13px] leading-5 text-ink placeholder:text-ink-tertiary focus:border-focus focus:outline-none read-only:opacity-60" />
            <p id={hintId} className="mt-1.5 text-[12px] leading-4 text-ink-secondary">
              {refused
                ? <span data-platform-reason-invalid="" className="text-danger">{t("platformHome.reasonInvisible")}</span>
                : t("platformHome.reasonHint", { min: REASON_MIN, max: REASON_MAX })}
            </p>
            {error && <p role="alert" className="mt-3 rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-[13px] text-danger">{error}</p>}
          </div>
          <div className="mt-5 flex flex-wrap justify-end gap-2 border-t border-hairline/40 px-5 py-4">
            <button type="button" aria-disabled={busy || undefined} onClick={() => { if (!busyRef.current) onClose(); }} className={`${BUTTON} aria-disabled:opacity-45`}>{t("platformHome.cancel")}</button>
            <button type="submit" data-platform-dialog-confirm="" disabled={!fits} aria-disabled={busy || undefined} aria-busy={busy || undefined} className={`${PRIMARY} aria-disabled:opacity-45`}>
              {busy && <Loader2 size={14} aria-hidden className="animate-spin" />}{confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

/** The temporary password, once: it lives only in the caller's state until Done. */
export function TemporaryCard({ name, password, expires, onDone }: { name: string; password: string; expires: string; onDone: () => void }) {
  const { state, copy } = useCopyFeedback(password);
  return (
    <div data-platform-temporary="" role="status" className="rounded-2xl border border-accent/30 bg-accent/10 p-4 sm:p-5">
      <div className="flex items-center gap-3">
        <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent-text"><KeyRound size={18} /></span>
        <h3 className="min-w-0 flex-1 text-[15px] font-semibold">{t("platformHome.temporaryFor", { name })}</h3>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-hairline/50 bg-inset p-2 ps-3">
        <code dir="ltr" className="min-w-0 flex-1 select-all break-all font-mono text-[17px] tracking-wide text-ink">{password}</code>
        <button type="button" data-platform-copy="" onClick={copy} className={BUTTON}>
          {state === "copied" ? <Check size={14} aria-hidden className="text-success" /> : state === "failed" ? <X size={14} aria-hidden className="text-danger" /> : <Copy size={14} aria-hidden />}
          {t(state === "copied" ? "people.copied" : state === "failed" ? "common.copyFailed" : "people.copy")}
        </button>
      </div>
      <p className="mt-3 text-[13px] font-medium text-ink">{t("platformHome.temporaryExpires", { when: expires })}</p>
      <p className="mt-1 text-[13px] leading-5 text-ink-secondary">{t("platformHome.temporaryHandOver")}</p>
      <div className="mt-4 flex justify-end">
        <button type="button" onClick={onDone} className={PRIMARY}>{t("platformHome.done")}</button>
      </div>
    </div>
  );
}

/** One or two initials from a name, else the address's first letter. */
export function initials(name: string): string {
  const words = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  const letters = words.slice(0, 2).map((word) => [...word][0] ?? "").join("");
  return (letters || "?").toLocaleUpperCase();
}

export function StatCard({ icon, label, value, tone }: { icon: ReactNode; label: string; value: string; tone?: "warning" }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-hairline/40 bg-card p-4">
      <span aria-hidden className={`flex size-8 items-center justify-center rounded-lg ${tone === "warning" ? "bg-warning/10 text-warning" : "bg-accent/10 text-accent-text"}`}>{icon}</span>
      {/* The term comes first for a screen reader; the number reads first on screen. */}
      <div className="flex min-w-0 flex-col-reverse gap-1">
        <dt className="text-[12px] leading-4 text-ink-secondary">{label}</dt>
        <dd className="text-[24px] font-semibold leading-7 tabular-nums tracking-tight text-ink">{value}</dd>
      </div>
    </div>
  );
}

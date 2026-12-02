// What Clinicle support (the platform admin) changed, told to the clinic's owner and admins at the top of the main pane until
// each of them says Got it (GET/POST /api/clinic/support-notices[/seen]). Only an owner or admin clinic account asks;
// any other viewer, an unknown one included, shows nothing and sends nothing. A people frame (every people write, a new
// notice included) or missed frames read the notices again, so an open window shows a new one without a reload.
// Reads are numbered: an answer older than one already shown is dropped, and Got it drops every read still in flight
// (and hides anything up to what it marked), so a late answer never brings back what was just dismissed.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";

import { listenLiveFrames } from "@/lib/live-events";
import { intlLocale, t } from "@/lib/i18n";
import { api } from "@/state/api";
import { useStore } from "@/state/store";
import { can, isAdmin, useViewer } from "../../lib/viewer";

export interface SupportNotice {
  id: string;
  at: number;
  action: "owner-assigned" | "password-reset";
  actorEmail: string;
  target: { id: string; email: string; name: string };
  reason: string;
}

export const SUPPORT_NOTICES_PATH = "/api/clinic/support-notices";
/** It sits at the top of the main pane, so it shows the newest notice and keeps the rest behind Show all (n). */
export const SUPPORT_NOTICES_SHOWN = 1;

// A name keeps its own direction inside the sentence (first-strong isolate).
const isolate = (text: string) => `⁨${text}⁩`;
const what = (notice: SupportNotice) => {
  const name = isolate(notice.target.name.trim() || notice.target.email);
  return notice.action === "owner-assigned" ? t("supportNotice.ownerAssigned", { name }) : t("supportNotice.passwordReset", { name });
};

export function SupportNotices() {
  const viewer = useViewer();
  const { dispatch } = useStore();
  const titleId = useId();
  // As the server serves them: to the owner and admins (routes/people.ts) holding people.view everywhere (routes.ts).
  const allowed = viewer.kind === "person" && isAdmin(viewer) && can(viewer, "people.view", "all");
  const who = viewer.kind === "person" ? viewer.person.id : null;
  const [notices, setNotices] = useState<SupportNotice[]>([]);
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sent = useRef(0);
  const shownRead = useRef(0);
  const markedUpTo = useRef(0);

  const load = useCallback(async () => {
    const read = ++sent.current;
    try {
      const answer = await api<{ notices?: unknown }>(SUPPORT_NOTICES_PATH);
      if (read <= shownRead.current) return;
      shownRead.current = read;
      const list = Array.isArray(answer.notices) ? (answer.notices as SupportNotice[]) : [];
      setNotices(list.filter((notice) => notice.at > markedUpTo.current));
    } catch {
      // Keeps what it shows; the next people frame or page load reads again.
    }
  }, []);
  useEffect(() => {
    setNotices([]);
    markedUpTo.current = 0;
    shownRead.current = sent.current;
    if (!allowed) return;
    void load();
    return listenLiveFrames({ onFrame: (frame) => { if (frame.kind === "people") void load(); }, onMissedFrames: () => void load() });
  }, [allowed, who, load]);

  if (!allowed || notices.length === 0) return null;
  const newest = Math.max(...notices.map((notice) => notice.at));
  const shown = all ? notices : notices.slice(0, SUPPORT_NOTICES_SHOWN);
  const gotIt = async () => {
    setBusy(true);
    setError("");
    try {
      await api(`${SUPPORT_NOTICES_PATH}/seen`, { method: "POST", body: JSON.stringify({ upTo: newest }) });
      markedUpTo.current = Math.max(markedUpTo.current, newest);
      shownRead.current = sent.current;
      setNotices((now) => now.filter((notice) => notice.at > newest));
      setAll(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    // On a phone the drawer button sits over the pane's top start corner: the card starts below it.
    <div className="shrink-0 px-3 pt-3 max-md:pt-14">
      <section data-support-notices="" aria-labelledby={titleId}
        className="chat-column flex max-h-[40vh] w-full flex-col rounded-xl border border-accent/25 bg-accent/10 text-[13px] text-ink">
        <div className="flex items-start gap-3 px-4 pt-3.5">
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-accent-text"><ShieldCheck size={17} /></span>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[14px] font-semibold leading-5">{t("supportNotice.title")}</h2>
            <p className="mt-0.5 leading-5 text-ink-secondary max-sm:hidden">{t("supportNotice.body")}</p>
          </div>
        </div>
        <ul className="mt-3 min-h-0 flex-1 overflow-y-auto px-4">
          {shown.map((notice) => (
            <li key={notice.id} data-support-notice={notice.id} className="border-t border-accent/15 py-2.5 ps-11 first:border-t-0 max-sm:ps-0">
              <p className="font-medium leading-5">{what(notice)}</p>
              <p className="mt-0.5 flex flex-wrap gap-x-2 text-[12px] leading-4 text-ink-secondary">
                <time dateTime={new Date(notice.at).toISOString()}>{new Date(notice.at).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" })}</time>
                <span aria-hidden>·</span>
                <span>{t("supportNotice.by")} <bdi dir="ltr">{notice.actorEmail}</bdi></span>
              </p>
              <blockquote dir="auto" aria-label={t("supportNotice.reason")}
                className="mt-1.5 whitespace-pre-line break-words border-s-2 border-accent/40 ps-2.5 leading-5 text-ink">
                {notice.reason}
              </blockquote>
            </li>
          ))}
        </ul>
        {error && <p role="alert" className="px-4 pt-2 text-[12px] text-danger max-sm:px-4">{error}</p>}
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3 pt-2 sm:ps-15">
          <button type="button" data-support-got-it="" disabled={busy} onClick={() => void gotIt()} className="ui-button ui-button-md ui-button-primary">{t("supportNotice.gotIt")}</button>
          <button type="button" data-support-activity="" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "activity" })} className="ui-button ui-button-md">
            {t("supportNotice.openActivity")}
          </button>
          {notices.length > SUPPORT_NOTICES_SHOWN && (
            <button type="button" data-support-more="" aria-expanded={all} onClick={() => setAll(!all)}
              className="ms-auto rounded-md px-2 py-1 text-[12px] font-medium text-accent-text hover:bg-accent/10">
              {all ? t("supportNotice.showFewer") : t("supportNotice.showAll", { count: notices.length })}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

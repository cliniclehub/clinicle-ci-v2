import { useCallback, useEffect, useState } from "react";

import { formatLocale, t } from "@/lib/i18n";
import { localizedRelativeTime } from "@/lib/relative-time";
import { api } from "@/state/store";
import { SettingsGroup } from "./SettingsPrimitives";

type Reason = "unsupported-type" | "no-text" | "layout-unavailable" | "unreadable" | "too_large" | "download-refused";
interface Status {
  configured: boolean;
  serviceAccount?: string;
  provider?: "coneshare" | "drive";
  coneshare?: { origin: string; locked: boolean; selected: string[] };
  syncing?: boolean;
  syncedAt?: number;
  lastError?: { code: string; message: string; at: number };
  counts?: { indexed: number; duplicates: number; skipped: number };
}
interface Room { id: string; name: string }
interface DataRoomFile { fileId: string; name: string; link: string; status: "indexed" | "duplicate" | "skipped"; reason?: Reason }

const POLL_MS = 2000;
const ROW = "flex min-w-0 items-center gap-3 px-4 py-2.5";
const LIST = "flex flex-col divide-y divide-hairline/30 overflow-hidden rounded-xl border border-hairline/40 bg-card";
const REASONS = {
  "unsupported-type": "dataRoom.reason.unsupportedType", "no-text": "dataRoom.reason.noText", unreadable: "dataRoom.reason.unreadable",
  "layout-unavailable": "dataRoom.reason.layoutUnavailable", too_large: "dataRoom.reason.tooLarge", "download-refused": "dataRoom.reason.downloadRefused",
} as const;

export function DataRoomSettings({ showTitle = true }: { showTitle?: boolean }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [files, setFiles] = useState<DataRoomFile[]>([]);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    const next = await api<Status>("/api/data-room/status", { signal });
    if (signal?.aborted) return;
    setStatus(next);
    if (next.configured && !next.syncing) {
      // Not tied to the signal: the poll that sees the sync end is cancelled by that very status change, and its file
      // list must still land.
      const body = await api<{ files: DataRoomFile[] }>("/api/data-room/files");
      setFiles(body.files);
    } else {
      setFiles([]);
    }
  }, []);

  useEffect(() => {
    const cancel = new AbortController();
    void load(cancel.signal).catch((cause: unknown) => { if (!cancel.signal.aborted) setError(cause instanceof Error ? cause.message : t("dataRoom.failed")); });
    return () => cancel.abort();
  }, [load]);

  const syncing = status?.syncing === true;
  useEffect(() => {
    if (!syncing) return;
    const cancel = new AbortController();
    const timer = setInterval(() => { void load(cancel.signal).catch(() => {}); }, POLL_MS);
    return () => { cancel.abort(); clearInterval(timer); };
  }, [syncing, load]);

  const syncNow = async () => {
    setStarting(true);
    setError("");
    try {
      await api("/api/data-room/sync", { method: "POST", body: JSON.stringify({}) });
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("dataRoom.failed"));
    } finally {
      setStarting(false);
    }
  };

  const skipped = files.filter((file) => file.status === "skipped");
  const indexed = files.filter((file) => file.status !== "skipped");
  const counts = status?.counts;
  return (
    <SettingsGroup {...(showTitle ? { label: t("dataRoom.title") } : {})} block="data-room">
      <div className="flex min-w-0 flex-col gap-3" data-data-room="">
        {error && <p role="alert" className="ps-4 text-[13px] text-danger">{error}</p>}
        {status?.coneshare && <ConeshareConnection setup={status.coneshare} syncing={syncing} onConnected={load} />}
        {status === null ? (!error && <p role="status" className="ps-4 text-[13px] text-ink-secondary">{t("dataRoom.loading")}</p>)
          : !status.configured ? (!status.coneshare && <p className="ps-4 text-[13px] leading-relaxed text-ink-secondary">{t("dataRoom.notConfigured")}</p>)
            : <>
              <div className={LIST}>
                {status.serviceAccount && <p className={`${ROW} text-[13px] text-ink-secondary`}>{t("dataRoom.share", { account: `⁨${status.serviceAccount}⁩` })}</p>}
                <div className={`${ROW} justify-between`}>
                  <div className="min-w-0 flex-1 text-[13px] text-ink-secondary">
                    <p>{syncing ? t("dataRoom.syncing") : status.syncedAt ? t("dataRoom.lastSync", { when: localizedRelativeTime(status.syncedAt, formatLocale()) }) : t("dataRoom.neverSynced")}</p>
                    {counts && <p>{t("dataRoom.counts", { indexed: counts.indexed, duplicates: counts.duplicates, skipped: counts.skipped })}</p>}
                  </div>
                  <button type="button" className="shrink-0 rounded-lg px-3 py-1.5 text-[13px] text-accent hover:bg-raised disabled:opacity-50"
                    disabled={syncing || starting} onClick={() => void syncNow()}>{t("dataRoom.syncNow")}</button>
                </div>
                {status.lastError && <p role="alert" className={`${ROW} text-[13px] text-danger`}>{t("dataRoom.lastError", { message: status.lastError.message })}</p>}
              </div>
              {indexed.length > 0 && (
                <details className={LIST}>
                  <summary className="cursor-pointer px-4 py-2.5 text-[13px] text-ink">{t("dataRoom.browseFiles")}</summary>
                  <ul className="max-h-80 overflow-y-auto">
                    {indexed.map((file) => (
                      <li key={file.fileId} className={ROW}>
                        <bdi className="min-w-0 flex-1 break-words text-[13px] text-ink">{file.name}</bdi>
                        {file.status === "duplicate" && <span className="text-[12px] text-ink-secondary">{t("dataRoom.duplicate")}</span>}
                        <a className="shrink-0 text-[13px] text-accent" href={file.link} target="_blank" rel="noopener noreferrer">{t("dataRoom.openSource")}</a>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {skipped.length > 0 && (
                <div className={LIST} data-data-room-skipped="">
                  <p className={`${ROW} text-[13px] text-ink-secondary`}>{t("dataRoom.skippedTitle")}</p>
                  {skipped.map((file) => (
                    <div key={file.fileId} className={ROW}>
                      <div className="min-w-0 flex-1">
                        <bdi className="block truncate text-[14px] text-ink">{file.name}</bdi>
                        <p className="text-[12px] text-ink-secondary">{file.reason ? t(REASONS[file.reason]) : t("dataRoom.reason.unreadable")}</p>
                      </div>
                      <a className="shrink-0 text-[13px] text-accent" href={file.link} target="_blank" rel="noopener noreferrer">{t("dataRoom.openSource")}</a>
                    </div>
                  ))}
                </div>
              )}
            </>}
      </div>
    </SettingsGroup>
  );
}

function ConeshareConnection({ setup, syncing, onConnected }: {
  setup: NonNullable<Status["coneshare"]>;
  syncing: boolean;
  onConnected(): Promise<void>;
}) {
  const [key, setKey] = useState("");
  const [rooms, setRooms] = useState<Room[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setError("");
    setPending(true);
    try {
      if (rooms === null) {
        const found = await api<{ rooms: Room[] }>("/api/data-room/coneshare/rooms", {
          method: "POST", body: JSON.stringify({ key }),
        });
        setRooms(found.rooms);
        setSelected(setup.selected.filter((id) => found.rooms.some((room) => room.id === id)));
      } else {
        await api("/api/data-room/coneshare", {
          method: "PUT", body: JSON.stringify({ key, rooms: selected }),
        });
        setKey("");
        setRooms(null);
        await onConnected();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("dataRoom.failed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <form className={LIST} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className={`${ROW} flex-wrap justify-between`}>
        <div className="min-w-0">
          <p className="text-[14px] font-medium text-ink">{t("dataRoom.coneshare")}</p>
          <p dir="ltr" className="break-all text-start text-[12px] text-ink-secondary">{setup.origin}</p>
        </div>
        {setup.selected.length > 0 && <span className="text-[12px] text-ink-secondary">{t("dataRoom.roomsSelected", { count: setup.selected.length })}</span>}
      </div>
      {setup.locked ? <p className={`${ROW} text-[13px] text-ink-secondary`}>{t("dataRoom.managed")}</p> : <>
        <label className={`${ROW} flex-col items-stretch gap-1 text-[13px] text-ink`}>
          {t("dataRoom.apiKey")}
          <input type="password" autoComplete="off" spellCheck={false} maxLength={512} dir="ltr"
            className="min-w-0 rounded-lg border border-hairline/60 bg-control px-3 py-2 text-ink"
            value={key} disabled={pending} onChange={(event) => {
              setKey(event.currentTarget.value);
              setRooms(null);
              setSelected([]);
            }} />
        </label>
        {rooms !== null && <fieldset className="max-h-64 overflow-y-auto px-4 py-2" disabled={pending || syncing}>
          <legend className="text-[13px] font-medium text-ink">{t("dataRoom.selectRooms")}</legend>
          <p className="mb-2 text-[12px] text-ink-secondary">{t(rooms.length ? "dataRoom.sharedRooms" : "dataRoom.noRooms")}</p>
          {rooms.map((room) => (
            <label key={room.id} className="flex items-center gap-2 py-1 text-[13px] text-ink">
              <input type="checkbox" checked={selected.includes(room.id)} onChange={(event) => {
                const checked = event.currentTarget.checked;
                setSelected((ids) => checked ? [...ids, room.id] : ids.filter((id) => id !== room.id));
              }} />
              <bdi className="min-w-0 flex-1 break-words">{room.name}</bdi>
            </label>
          ))}
        </fieldset>}
        {error && <p role="alert" className={`${ROW} text-[13px] text-danger`}>{error}</p>}
        <div className={`${ROW} justify-end`}>
          <button type="submit" disabled={pending || syncing || !key.trim() || (rooms !== null && selected.length === 0)}
            className="rounded-lg bg-control px-3 py-1.5 text-[13px] text-accent hover:bg-raised disabled:opacity-50">
            {t(pending ? "dataRoom.connecting" : rooms === null ? "dataRoom.checkKey" : "dataRoom.connectSync")}
          </button>
        </div>
      </>}
    </form>
  );
}

// Settings → Data → Conversations (K30, spec B§3.8): on a clinic server the owner and admins see THAT each conversation
// exists, which bot, who started it and when, and when it last moved. Never a title, a message or a share list, and no row
// opens a conversation: every content route answers them 404.
import { useCallback, useEffect, useRef, useState } from "react";

import { activeLocale, formatLocale, t } from "@/lib/i18n";
import { api } from "@/state/api";
import { Select } from "../Select";
import { SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows } from "../SettingsPrimitives";

interface ConversationRow {
  threadId: string;
  botId: string;
  botName: string;
  starter: { email: string; name: string } | null;
  createdAt: number;
  lastActivityAt: number;
}
interface Listing { conversations: ConversationRow[]; next: number | null }

const PAGE = 100;
const when = (ms: number): string => new Date(ms).toLocaleString(formatLocale(), { dateStyle: "medium", timeStyle: "short" });

export function ClinicConversationsSection() {
  const [bot, setBot] = useState("");
  const [starter, setStarter] = useState("");
  const [rows, setRows] = useState<ConversationRow[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What the filters offer is everything seen so far: a filtered answer holds fewer bots and people than the whole list.
  const [bots, setBots] = useState<Map<string, string>>(new Map());
  const [people, setPeople] = useState<Map<string, string>>(new Map());
  const generation = useRef(0);

  const load = useCallback(async (before: number | null) => {
    const mine = ++generation.current;
    setLoading(true);
    setError(null);
    const query = new URLSearchParams({ limit: String(PAGE) });
    if (bot) query.set("botId", bot);
    if (starter) query.set("starter", starter);
    if (before !== null) query.set("before", String(before));
    try {
      const answer = await api<Listing>(`/api/clinic/conversations?${query.toString()}`);
      if (mine !== generation.current) return;
      const listed = Array.isArray(answer?.conversations) ? answer.conversations : [];
      setRows((current) => (before === null ? listed : [...current, ...listed]));
      setNext(typeof answer?.next === "number" ? answer.next : null);
      setBots((known) => new Map([...known, ...listed.map((row): [string, string] => [row.botId, row.botName])]));
      setPeople((known) => new Map([...known, ...listed.flatMap((row): Array<[string, string]> => (row.starter ? [[row.starter.email, row.starter.name || row.starter.email]] : []))]));
    } catch (cause) {
      if (mine === generation.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [bot, starter]);

  useEffect(() => { void load(null); }, [load]);

  const byName = (map: Map<string, string>) => [...map].sort((a, b) => a[1].localeCompare(b[1], activeLocale()));
  return (
    <SettingsGroup label={t("clinicConversations.title")} block="conversations" description={t("clinicConversations.subtitle")}>
      <SettingsRows>
        <SettingRow title={t("clinicConversations.colBot")}>
          <Select data-clinic-filter="bot" value={bot} aria-label={t("clinicConversations.filterBot")} onChange={(event) => setBot(event.target.value)}>
            <option value="">{t("clinicConversations.allBots")}</option>
            {byName(bots).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </SettingRow>
        <SettingRow title={t("clinicConversations.colStarter")}>
          <Select data-clinic-filter="starter" value={starter} aria-label={t("clinicConversations.filterStarter")} onChange={(event) => setStarter(event.target.value)}>
            <option value="">{t("clinicConversations.allPeople")}</option>
            {byName(people).map(([email, name]) => <option key={email} value={email}>{name}</option>)}
          </Select>
        </SettingRow>
      </SettingsRows>
      {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
      {rows.length === 0 && !loading && !error ? <SettingsRows><SettingsEmptyRow>{t("clinicConversations.empty")}</SettingsEmptyRow></SettingsRows> : rows.length > 0 && (
        <SettingsRows>
          <table data-clinic-conversations="" className="w-full text-[13px] leading-[18px]">
            <thead>
              <tr className="text-start text-[12px] text-ink-secondary">
                {(["colBot", "colStarter", "colStarted", "colLast"] as const).map((column) => (
                  <th key={column} scope="col" className="px-4 py-2 text-start font-medium">{t(`clinicConversations.${column}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.threadId} data-clinic-conversation="" className="border-t-[0.5px] border-(--settings-edge)">
                  <td className="px-4 py-2 text-start text-ink"><bdi>{row.botName}</bdi></td>
                  <td className="px-4 py-2 text-start text-ink">{row.starter ? <bdi>{row.starter.name || row.starter.email}</bdi> : <span className="text-ink-secondary">{t("clinicConversations.nobody")}</span>}</td>
                  <td className="px-4 py-2 text-start tabular-nums text-ink-secondary">{when(row.createdAt)}</td>
                  <td className="px-4 py-2 text-start tabular-nums text-ink-secondary">{when(row.lastActivityAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </SettingsRows>
      )}
      {next !== null && (
        <div className="px-4">
          <button type="button" data-clinic-conversations-more="" disabled={loading} className="ui-button ui-button-md rounded-full" onClick={() => void load(next)}>
            {t("clinicConversations.more")}
          </button>
        </div>
      )}
    </SettingsGroup>
  );
}

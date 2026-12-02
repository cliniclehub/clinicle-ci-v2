// Settings → Account → What you can do (spec §C-3.8): a clinic account's own permissions, read-only: the counts, what an admin
// gave them, and See all, the same table with nothing to change. Asking for a change is the admin's job.
import { useCallback, useEffect, useState } from "react";

import type { AccessCatalog, PersonAccess } from "../../../../../be/ai/shared/access";
import { formatLocale, t } from "@/lib/i18n";
import { SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { getCatalog, getMine } from "./api";
import { summaryCounts } from "./model";
import type { LocaleKey } from "@/locales";
import { boxName, Legend, PermissionTable } from "./PermissionTable";

export function YourPermissionsGroup() {
  const [catalog, setCatalog] = useState<AccessCatalog | null>(null);
  const [mine, setMine] = useState<PersonAccess | null>(null);
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);
  const load = useCallback(() => {
    setFailed(false);
    void Promise.all([getCatalog(), getMine()]).then(([loaded, page]) => {
      if (!Array.isArray(loaded.areas) || !Array.isArray(page.boxes)) return setFailed(true);
      setCatalog(loaded);
      setMine(page);
    }, () => setFailed(true));
  }, []);
  useEffect(load, [load]);

  if (failed) return <p role="alert" className="flex items-center gap-3 px-4 text-[13px] text-ink">{t("access.error.load")}<button type="button" className="ui-button" onClick={load}>{t("access.error.retry")}</button></p>;
  if (!mine || !catalog) return null;
  const counts = summaryCounts(mine.boxes, new Map());
  const given = mine.boxes.filter((box) => box.state === "personal-add" && box.personal);
  const name = mine.person.name || mine.person.email;
  return (
    <SettingsGroup label={t("access.mine.title")} block="permissions" description={t("access.mine.subtitle")}
      actions={<button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="ui-button">{t(all ? "access.mine.hide" : "access.mine.open")}</button>}>
      <SettingsRows>
        <dl className="flex flex-col gap-1.5 px-4 py-3 text-[13px] text-ink">
          {([["access.summary.bots", counts.bots], ["access.summary.knowledge", counts.knowledge], ["access.summary.data", counts.data]] as const).map(([key, count]) => (
            <div key={key} className="flex items-center justify-between gap-3"><dt>{t(key)}</dt><dd className="tabular-nums">{count}</dd></div>
          ))}
        </dl>
        {given.length > 0 && (
          <ul className="flex flex-col gap-1 border-t border-hairline/20 px-4 py-3 text-[12px] text-ink-secondary">
            {given.map((box) => (
              <li key={`${box.area}|${box.item ?? ""}|${box.action}`}>
                {t("access.bar.lineAdd", { action: t(`permissions.action.${box.action}` as LocaleKey), item: boxName(box, catalog, mine.items) })}{" · "}
                {t("access.mine.givenYou", { by: box.personal!.by, date: new Date(box.personal!.at).toLocaleDateString(formatLocale()) })}
              </li>
            ))}
          </ul>
        )}
      </SettingsRows>
      {all && <>
        <Legend mode="person" name={name} />
        <PermissionTable catalog={catalog} boxes={mine.boxes} items={mine.items} mode="person" subject={name} drafts={new Map()} rtl={document.documentElement.dir === "rtl"} onChange={() => undefined} />
      </>}
    </SettingsGroup>
  );
}

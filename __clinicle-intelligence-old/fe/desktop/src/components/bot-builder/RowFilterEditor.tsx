import { useState } from "react";

import type { SqlMappingDefinition, SqlRowFilter } from "../../../../../be/ai/shared/agent-platform";
import { t } from "@/lib/i18n";
import { Segmented } from "../SettingsPrimitives";
import { Select } from "../Select";
import { Field, inputCls, Problem } from "./ui";

type Source = SqlRowFilter["source"];
/** A declared column type whose row-filter values must be numbers (the server's validateSemantics says the same). */
const NUMERIC = /^(?:int|bigint|smallint|tinyint|numeric|decimal)\b/iu;
const NUMBER = /^-?\d+(\.\d+)?$/u;

const parsed = (text: string): SqlMappingDefinition | null => {
  try {
    const value = JSON.parse(text) as SqlMappingDefinition;
    return Array.isArray(value?.objects) ? value : null;
  } catch {
    return null;
  }
};

/**
 * The mapping form's "Rows each person may see" panel (SPEC-P34 P4 §3.6): one object's row filter, read from and written
 * to the definition JSON, which stays the source of truth. By department or clinic role, each key maps to the values its
 * people may see, and a key may see every row. A JSON that does not parse turns the panel off.
 */
export function RowFilterEditor({ definition, onChange, departments, roles }: {
  definition: string; onChange: (next: string) => void; departments: readonly string[]; roles: ReadonlyArray<{ id: string; name: string }>;
}) {
  const [index, setIndex] = useState(0);
  const value = parsed(definition);
  const objects = value?.objects ?? [];
  const object = objects[Math.min(index, objects.length - 1)];
  const filter = object?.rowFilter;
  const write = (next: SqlRowFilter | null) => {
    if (!value || !object) return;
    const { rowFilter: _old, ...rest } = object;
    onChange(JSON.stringify({ ...value, objects: objects.map((entry) => entry === object ? { ...rest, ...(next ? { rowFilter: next } : {}) } : entry) }, null, 2));
  };
  const keyed = filter && (filter.source === "department" || filter.source === "clinic_role") ? filter : null;
  const keys = keyed?.source === "clinic_role" ? roles.map(({ id, name }) => ({ id, name })) : departments.map((name) => ({ id: name, name }));
  const setSource = (source: Source) => {
    if (!filter) return;
    write(source === "department" || source === "clinic_role"
      ? { column: filter.column, source, values: keyed?.source === source ? keyed.values : {}, allRows: keyed?.source === source ? keyed.allRows : [] }
      : { column: filter.column, source });
  };
  const setValues = (key: string, text: string) => {
    if (!keyed) return;
    const list = [...new Set(text.split(",").map((part) => part.trim()).filter(Boolean))];
    const { [key]: _old, ...others } = keyed.values;
    write({ ...keyed, values: { ...others, ...(list.length ? { [key]: list } : {}) } });
  };
  const setAll = (key: string, all: boolean) => {
    if (keyed) write({ ...keyed, allRows: all ? [...keyed.allRows, key] : keyed.allRows.filter((held) => held !== key) });
  };
  const type = object?.columns.find(({ name }) => filter && name.toLowerCase() === filter.column.toLowerCase())?.type ?? "";
  const words = keyed && NUMERIC.test(type) && Object.values(keyed.values).flat().some((entry) => !NUMBER.test(entry));

  return (
    <fieldset disabled={!object} data-testid="row-filter" className="flex min-w-0 flex-col gap-2 disabled:opacity-60">
      <legend className="text-[12px] font-medium text-ink">{t("botBuilder.catalog.rowFilter")}</legend>
      {!value && <Problem text={t("botBuilder.sql.badJson")} />}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("botBuilder.catalog.rowObject")}>
          <Select aria-label={t("botBuilder.catalog.rowObject")} data-testid="row-object" value={String(objects.indexOf(object!))} onChange={(event) => setIndex(Number(event.target.value))}>
            {objects.map((entry, at) => <option key={entry.name} value={at}>{entry.name}</option>)}
          </Select>
        </Field>
        <Field label={t("botBuilder.catalog.rowColumn")} hint={t("botBuilder.catalog.rowFilterHint")}>
          <input className={inputCls} data-testid="row-column" value={filter?.column ?? ""} placeholder={t("botBuilder.catalog.noRowFilter")}
            onChange={(event) => write(event.target.value.trim() ? { ...(filter ?? { source: "workspace" }), column: event.target.value.trim() } as SqlRowFilter : null)} />
        </Field>
      </div>
      {filter && <Field label={t("botBuilder.catalog.rowSource")}>
        <Segmented label={t("botBuilder.catalog.rowSource")} value={filter.source} onChange={setSource} options={[
          { value: "workspace", label: t("botBuilder.catalog.rowWorkspace") }, { value: "person_email", label: t("botBuilder.catalog.rowPerson") },
          { value: "department", label: t("botBuilder.catalog.rowDepartment") }, { value: "clinic_role", label: t("botBuilder.catalog.rowRole") },
        ]} />
      </Field>}
      {keyed && <ul className="flex flex-col gap-1">
        {keys.map(({ id, name }) => {
          const held = Object.hasOwn(keyed.values, id) ? keyed.values[id]!.join(", ") : "";
          return (
            <li key={`${keyed.source}-${id}`} className="grid items-center gap-2 sm:grid-cols-[1fr_2fr_auto]">
              <label className="contents">
                <span className="text-[13px] text-ink">{name}</span>
                <input key={held} className={inputCls} data-testid={`row-values-${id}`} aria-label={`${name}: ${t("botBuilder.catalog.rowValues")}`}
                  placeholder={t("botBuilder.catalog.rowValues")} defaultValue={held} onBlur={(event) => { if (event.target.value !== held) setValues(id, event.target.value); }} />
              </label>
              <label className="flex items-center gap-1.5 text-[12px] text-ink-secondary">
                <input type="checkbox" data-testid={`row-all-${id}`} checked={keyed.allRows.includes(id)} onChange={(event) => setAll(id, event.target.checked)} />
                {t("botBuilder.catalog.rowAll")}
              </label>
            </li>
          );
        })}
      </ul>}
      {words && <Problem text={t("botBuilder.catalog.rowNumbers", { column: filter!.column })} />}
    </fieldset>
  );
}

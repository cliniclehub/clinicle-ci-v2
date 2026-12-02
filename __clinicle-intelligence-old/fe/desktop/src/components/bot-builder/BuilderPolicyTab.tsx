import { useState } from "react";

import {
  BUILDER_CAPABILITY_MODES, CAPABILITY_TYPES, type BuilderCapabilityMode, type BuilderPolicyView,
} from "../../../../../be/ai/shared/agent-platform";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { Select } from "../Select";
import { platformApi, problemOf } from "./api";
import { CAPABILITY_LABEL } from "./BotEditor";
import { OFFERED_CAPABILITIES } from "./knowledge";
import { Field, Panel, primaryCls, Problem, Toggle } from "./ui";

const MODE_LABEL: Record<BuilderCapabilityMode, LocaleKey> = {
  publish: "botBuilder.policy.publish", review: "botBuilder.policy.review", hidden: "botBuilder.policy.hidden",
};

export function BuilderPolicyTab({ policy, onSaved }: { policy: BuilderPolicyView; onSaved: () => void }) {
  const [modes, setModes] = useState(policy.modes);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const changed = CAPABILITY_TYPES.some(({ key }) => (modes[key] ?? "publish") !== (policy.modes[key] ?? "publish"));

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      await platformApi.saveBuilderPolicy({ revision: policy.revision, modes });
      onSaved();
    } catch (error) {
      setProblem(problemOf(error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t("botBuilder.policy.title")} subtitle={t("botBuilder.policy.hint")}>
      <div className="grid gap-3 sm:grid-cols-2">
        {OFFERED_CAPABILITIES.map(({ key }) => (
          <Field key={key} label={t(CAPABILITY_LABEL[key])}>
            <Select aria-label={t(CAPABILITY_LABEL[key])} value={modes[key] ?? "publish"} disabled={busy}
              onChange={(event) => setModes({ ...modes, [key]: event.target.value as BuilderCapabilityMode })}>
              {BUILDER_CAPABILITY_MODES.map((mode) => <option key={mode} value={mode}>{t(MODE_LABEL[mode])}</option>)}
            </Select>
          </Field>
        ))}
      </div>
      <Problem text={problem} />
      <button type="button" className={primaryCls} disabled={busy || !changed} onClick={() => void save()}>{t("botBuilder.policy.save")}</button>
    </Panel>
  );
}

export function BuilderTemplatesTab({ policy, onSaved }: { policy: BuilderPolicyView; onSaved: () => void }) {
  const [enabled, setEnabled] = useState(policy.sqlAgentTemplate === true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setProblem(null);
    try {
      await platformApi.saveBuilderTemplates(policy.revision, enabled);
      onSaved();
    } catch (error) {
      setProblem(problemOf(error).message);
    } finally {
      setBusy(false);
    }
  }

  return <Panel title={t("botBuilder.templates.title")}>
    <fieldset disabled={busy} className="min-w-0">
      <Toggle label={t("botBuilder.templates.sqlAgent")} description={t("botBuilder.templates.sqlAgentHint")} checked={enabled} onChange={setEnabled} />
    </fieldset>
    <Problem text={problem} />
    <button type="button" className={primaryCls} disabled={busy || enabled === (policy.sqlAgentTemplate === true)} onClick={() => void save()}>{t("botBuilder.common.save")}</button>
  </Panel>;
}

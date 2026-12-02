// Settings → Account for a clinic account (spec D§3.5, K26): who is signed in, their role and departments, a way to change
// their own password (POST /api/me/password) and Sign out. It works in the desktop window too.
// Security: the passwords live only in this dialog's state: never in the store, browser storage, the URL or a log line.
import { useState } from "react";

import { formatLocale, t } from "@/lib/i18n";
import { shownRole, useViewer } from "@/lib/viewer";
import { api } from "@/state/api";
import type { LocaleKey } from "@/locales";
import { NEW_PASSWORD_MIN_LENGTH, newPasswordProblem } from "../../pair/ChangePasswordForm";
import { SettingRow, SettingsGroup, SettingsRows, SETTINGS_INPUT } from "../SettingsPrimitives";
import { SettingsDialog } from "../settings/SettingsDialog";
import { SignOutConfirm } from "../settings/SignOutConfirm";
import { useSettingsShell } from "../settings/settings-shell";

/** `email`: the account, in a hidden field so a password manager saves the new password under it. The length rules are the
 * sign-in page's (NEW_PASSWORD_MIN_LENGTH, NEW_PASSWORD_MAX_LENGTH); the server checks again. */
function ChangePasswordDialog({ email, onClose }: { email: string; onClose: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit() {
    const problem = newPasswordProblem(next, again, current);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await api("/api/me/password", { method: "POST", body: JSON.stringify({ currentPassword: current, newPassword: next }) });
      setDone(true);
      setCurrent("");
      setNext("");
      setAgain("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const field = (label: LocaleKey, value: string, set: (value: string) => void, autoComplete: string) => (
    <label className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium leading-[18px] text-ink">{t(label)}</span>
      <input type="password" dir="ltr" value={value} autoComplete={autoComplete} onChange={(event) => set(event.target.value)} className={SETTINGS_INPUT} />
    </label>
  );
  return (
    <SettingsDialog title={t("passwordChange.title")} onClose={onClose}
      footer={done ? <button type="button" className="ui-button ui-button-md ui-button-primary rounded-full" data-autofocus="" onClick={onClose}>{t("common.done")}</button> : <>
        <button type="button" className="ui-button ui-button-md rounded-full" onClick={onClose}>{t("common.cancel")}</button>
        <button type="button" data-clinic-password-submit="" disabled={busy || !current || !next || !again} className="ui-button ui-button-md ui-button-primary rounded-full" onClick={() => void submit()}>
          {busy ? t("passwordChange.saving") : t("passwordChange.submit")}
        </button>
      </>}>
      {done ? <p className="text-[13px] leading-[18px] text-ink-secondary">{t("passwordChange.done")}</p> : <>
        <p className="text-[13px] leading-[18px] text-ink-secondary">{t("passwordChange.intro")}</p>
        <input type="email" name="username" value={email} autoComplete="username" readOnly hidden data-clinic-password-username="" />
        {field("passwordChange.current", current, setCurrent, "current-password")}
        {field("passwordChange.next", next, setNext, "new-password")}
        {field("passwordChange.again", again, setAgain, "new-password")}
        <p className="text-[12px] leading-4 text-ink-secondary">{t("passwordChange.rule", { count: NEW_PASSWORD_MIN_LENGTH })}</p>
        {error && <p role="alert" className="text-[12px] leading-4 text-danger">{error}</p>}
      </>}
    </SettingsDialog>
  );
}

export function YourAccountGroup() {
  const viewer = useViewer();
  const { place } = useSettingsShell();
  const [changing, setChanging] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  if (viewer.kind !== "person") return null;
  const { person } = viewer;
  const role = shownRole(viewer);
  const departments = person.departments.length
    ? new Intl.ListFormat(formatLocale(), { type: "conjunction" }).format(person.departments)
    : t("clinicAccount.noDepartment");
  return (
    <SettingsGroup block="mausbot-account">
      <div data-clinic-account="">
        <SettingsRows>
          <SettingRow title={t("clinicAccount.signedInAs", { name: person.name || person.email })} subtitle={<bdi dir="ltr">{person.email}</bdi>}>{null}</SettingRow>
          <SettingRow title={t("clinicAccount.role")}>
            <span className="text-[13px] text-ink-secondary">{role && role !== "platform" ? t(`clinicRole.${role}` as LocaleKey) : null}</span>
          </SettingRow>
          <SettingRow title={t("clinicAccount.departments")}><span className="text-[13px] text-ink-secondary">{departments}</span></SettingRow>
          <SettingRow title={t("clinicAccount.changePassword")}>
            <button type="button" data-clinic-change-password="" className="settings-quiet cursor-pointer" onClick={() => setChanging(true)}>{t("clinicAccount.changePassword")}</button>
          </SettingRow>
          <SettingRow title={t("settings.account.signOutBrowser")}>
            <button type="button" data-clinic-sign-out="" data-danger="" className="settings-quiet cursor-pointer" onClick={() => setSigningOut(true)}>{t("settings.account.signOutShort")}</button>
          </SettingRow>
        </SettingsRows>
      </div>
      {changing && <ChangePasswordDialog email={person.email} onClose={() => setChanging(false)} />}
      {signingOut && <SignOutConfirm browser here={place.name} onConfirm={() => api("/api/auth/logout", { method: "POST" }).finally(() => location.reload())} onClose={() => setSigningOut(false)} />}
    </SettingsGroup>
  );
}

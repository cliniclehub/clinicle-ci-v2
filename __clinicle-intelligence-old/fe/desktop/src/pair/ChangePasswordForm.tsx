import { useState } from "react";
import { KeyRound } from "lucide-react";

import { t } from "../lib/i18n";
import { changePassword } from "../lib/session";
import { authButton as button, authInput as input, authLabel as fieldLabel } from "./AuthShell";

/** The server's shortest and longest password (`PASSWORD_MIN_LENGTH` / `PASSWORD_MAX_LENGTH` in
 * be/ai/server/password-accounts.ts); it refuses anything outside them. */
export const NEW_PASSWORD_MIN_LENGTH = 12;
export const NEW_PASSWORD_MAX_LENGTH = 256;

/** What is wrong with a new password before it is sent, or null: too short or too long, the two don't match, or it is the
 * current one. */
export function newPasswordProblem(next: string, again: string, current: string): string | null {
  if (next.length < NEW_PASSWORD_MIN_LENGTH) return t("passwordChange.rule", { count: NEW_PASSWORD_MIN_LENGTH });
  if (next.length > NEW_PASSWORD_MAX_LENGTH) return t("serverError.password.weak");
  if (next !== again) return t("passwordChange.mismatch");
  if (next === current) return t("passwordChange.same");
  return null;
}

export interface ChangePasswordFormProps {
  /** This device's name for the session the change signs in. */
  label: string;
  /** The account, when it is already known (a first sign-in); otherwise the form asks for it. */
  email?: string;
  /** The temporary password the server just accepted (a first sign-in): it is not asked for again. */
  current?: string;
  firstTime?: boolean;
  onDone(): void;
  /** Back to the sign-in form, with the server's sentence when the temporary password no longer works. */
  onBack(problem?: string): void;
}

/** Signed out: choose a new password and sign in (POST /api/auth/password/change, K26). Every password typed here is
 * cleared once its request is answered; none of them goes into the address, a log or the browser's storage. */
export function ChangePasswordForm({ label, email, current, firstTime = false, onDone, onBack }: ChangePasswordFormProps) {
  const [typedEmail, setTypedEmail] = useState("");
  const [typedCurrent, setTypedCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const username = (email ?? typedEmail).trim();
  const password = current ?? typedCurrent;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const problem = newPasswordProblem(next, again, password);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const result = await changePassword({ username, password, newPassword: next, label });
    setTypedCurrent("");
    setNext("");
    setAgain("");
    setBusy(false);
    if (result.ok) {
      onDone();
      return;
    }
    // The temporary password stopped working (expired, or reset meanwhile): only signing in again can go on.
    if (firstTime && (result.code === "temporary_expired" || result.code === "password_wrong")) {
      onBack(result.error);
      return;
    }
    setError(result.error);
  }

  return (
    <form onSubmit={submit} noValidate data-change-password>
      <h2 className="text-[18px] font-semibold tracking-tight">{t("passwordChange.title")}</h2>
      <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{t(firstTime ? "passwordChange.firstTime" : "passwordChange.intro")}</p>
      {email === undefined ? <>
        <label className={fieldLabel} htmlFor="change-email">{t("pair.accounts.email")}</label>
        <input id="change-email" type="email" inputMode="email" value={typedEmail} onChange={(e) => setTypedEmail(e.target.value)}
          autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} className={input} />
      </> : (
        // For password managers: the account the new password belongs to.
        <input type="email" name="username" value={email} autoComplete="username" readOnly hidden />
      )}
      {current === undefined ? <>
        <label className={fieldLabel} htmlFor="change-current">{t("passwordChange.current")}</label>
        <input id="change-current" type="password" value={typedCurrent} onChange={(e) => setTypedCurrent(e.target.value)} autoComplete="current-password" className={input} />
      </> : null}
      <label className={fieldLabel} htmlFor="change-next">{t("passwordChange.next")}</label>
      <input id="change-next" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" aria-describedby="change-rule" className={input} />
      <p id="change-rule" className="mt-1.5 text-[12px] text-ink-tertiary">{t("passwordChange.rule", { count: NEW_PASSWORD_MIN_LENGTH })}</p>
      <label className={fieldLabel} htmlFor="change-again">{t("passwordChange.again")}</label>
      <input id="change-again" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" className={input} />
      {error ? <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p> : null}
      <button type="submit" disabled={busy || !username || !password || !next || !again} className={`${button} inline-flex items-center justify-center gap-2`}>
        <KeyRound aria-hidden="true" className="size-4" strokeWidth={2} />
        {t(busy ? "passwordChange.saving" : "passwordChange.submitSignIn")}
      </button>
      <button type="button" onClick={() => onBack()} className="mt-4 text-[13px] text-accent-text underline-offset-2 hover:underline">
        {t("passwordChange.back")}
      </button>
    </form>
  );
}

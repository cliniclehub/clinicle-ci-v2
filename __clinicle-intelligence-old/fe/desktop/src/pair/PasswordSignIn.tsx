import { useState } from "react";
import { Lock } from "lucide-react";

import { t } from "../lib/i18n";
import { pairedDestination } from "../lib/phone-pairing";
import { signInWithPassword } from "../lib/session";
import { authButton as button, authInput as input, authLabel as fieldLabel } from "./AuthShell";
import { ChangePasswordForm } from "./ChangePasswordForm";

/** No password can sign in on this server yet: the command that makes the first account, in place of fields that could
 * not work. */
export function NoPasswordHint() {
  return <p className="mt-5 text-[13px] leading-relaxed text-ink-secondary">{t("serverError.password.noPeople")}</p>;
}

/** Changing a password instead of signing in: after a temporary one (`email` and `current` are what was just typed, held
 * only until the change is sent or abandoned), or asked for from the link (both empty). */
type Change = { email?: string; current?: string };

export function PasswordSignIn({ label, accounts = false }: { label: string; accounts?: boolean }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [change, setChange] = useState<Change | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const typed = password;
    setBusy(true);
    setError(null);
    const result = await signInWithPassword({ username: username.trim(), password: typed, label });
    setPassword("");
    setBusy(false);
    if (result.ok) {
      location.replace(pairedDestination(location.search));
      return;
    }
    if (result.code === "password_change_required") {
      setChange({ email: username.trim(), current: typed });
      return;
    }
    setError(result.error);
  }

  if (change) {
    return <ChangePasswordForm label={label} email={change.email} current={change.current} firstTime={change.current !== undefined}
      onDone={() => location.replace(pairedDestination(location.search))}
      onBack={(problem) => { setChange(null); setError(problem ?? null); }} />;
  }

  return (
    <form onSubmit={submit}>
      <label className={fieldLabel} htmlFor="signin-username">{t(accounts ? "pair.accounts.email" : "pair.username")}</label>
      <input
        id="signin-username"
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        autoComplete="username"
        {...(accounts ? { inputMode: "email" as const, dir: "ltr" } : {})}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className={input}
      />
      <label className={fieldLabel} htmlFor="signin-password">{t("pair.password")}</label>
      <input id="signin-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className={input} />
      {error ? <p role="alert" className="mt-3 text-[13px] text-danger">{error}</p> : null}
      <button type="submit" disabled={busy || !username.trim() || !password} className={`${button} inline-flex items-center justify-center gap-2`}>
        <Lock aria-hidden="true" className="size-4" strokeWidth={2} />
        {t(busy ? "pair.signingIn" : "pair.signIn")}
      </button>
      {accounts ? (
        <button type="button" onClick={() => { setPassword(""); setError(null); setChange({}); }} className="mt-4 text-[13px] text-accent-text underline-offset-2 hover:underline">
          {t("passwordChange.link")}
        </button>
      ) : null}
    </form>
  );
}

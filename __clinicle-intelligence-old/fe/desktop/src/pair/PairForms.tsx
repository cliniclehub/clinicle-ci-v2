import { t } from "../lib/i18n";
import { authButton as button, authInput as input, authLabel as fieldLabel } from "./AuthShell";

export interface EmailFormProps {
  email: string;
  otp: string;
  label: string;
  sent: boolean;
  busy: boolean;
  error: string | null;
  onEmail: (email: string) => void;
  onOtp: (otp: string) => void;
  onLabel: (label: string) => void;
  onResend: () => void;
  onUseCode: () => void;
  onSubmit: (e: React.FormEvent) => void;
}

export function EmailForm({ email, otp, label, sent, busy, error, onEmail, onOtp, onLabel, onResend, onUseCode, onSubmit }: EmailFormProps) {
  return (
    <form onSubmit={onSubmit}>
      <label className={fieldLabel} htmlFor="signin-email">
        {t("cloudBuy.signIn.email")}
      </label>
      <input id="signin-email" type="email" value={email} onChange={(e) => onEmail(e.target.value)} autoComplete="email" inputMode="email" spellCheck={false} className={input} />
      {sent ? (
        <>
          <label className={fieldLabel} htmlFor="signin-code">
            {t("pair.emailCode")}
          </label>
          <input
            id="signin-code"
            value={otp}
            onChange={(e) => onOtp(e.target.value)}
            placeholder="12345678"
            autoComplete="one-time-code"
            inputMode="numeric"
            spellCheck={false}
            className={`${input} font-mono text-[15px] tracking-[0.12em]`}
          />
          <label className={fieldLabel} htmlFor="signin-label">
            {t("pair.deviceLabel")}
          </label>
          <input id="signin-label" value={label} onChange={(e) => onLabel(e.target.value)} maxLength={80} className={input} />
        </>
      ) : null}
      {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
      <button type="submit" disabled={busy || !email.includes("@") || (sent && otp.replace(/\D/g, "").length < 8)} className={button}>
        {t(busy ? (sent ? "pair.signingIn" : "pair.sending") : sent ? "pair.signIn" : "cloudBuy.signIn.send")}
      </button>
      {sent ? (
        <button type="button" onClick={onResend} className="mt-3 w-full text-[13px] text-ink-secondary underline">
          {t("pair.resend")}
        </button>
      ) : null}
      <button type="button" onClick={onUseCode} className="mt-3 w-full text-[13px] text-ink-secondary underline">
        {t("pair.useCode")}
      </button>
    </form>
  );
}

export interface CodeFormProps {
  code: string;
  initialCode: string | null;
  label: string;
  busy: boolean;
  ready: boolean;
  problem: string | null;
  error: string | null;
  ownServer: boolean;
  emailOffered: boolean;
  onCode: (code: string) => void;
  onLabel: (label: string) => void;
  onUseEmail: () => void;
  onSubmit: (e: React.FormEvent) => void;
}

export function CodeForm({ code, initialCode, label, busy, ready, problem, error, ownServer, emailOffered, onCode, onLabel, onUseEmail, onSubmit }: CodeFormProps) {
  const fromLink = Boolean(initialCode) && code === initialCode;
  return (
    <form onSubmit={onSubmit}>
      <label className={fieldLabel} htmlFor="pair-code">
        {t("pair.code")}
      </label>
      <input
        id="pair-code"
        value={code}
        onChange={(e) => onCode(e.target.value)}
        placeholder="XXXX-XXXX-XXXX"
        aria-describedby={fromLink ? "pair-code-from-link" : undefined}
        autoComplete="one-time-code"
        autoCapitalize="characters"
        spellCheck={false}
        className={`${input} font-mono text-[15px] tracking-[0.12em]`}
      />
      {fromLink ? <p id="pair-code-from-link" className="mt-1 text-[12px] text-ink-secondary">{t("pair.fromLink")}</p> : null}
      <label className={fieldLabel} htmlFor="pair-label">
        {t("pair.deviceLabel")}
      </label>
      <input id="pair-label" value={label} onChange={(e) => onLabel(e.target.value)} maxLength={80} className={input} />
      {problem ? <p role="alert" className="mt-3 text-[13px] text-danger">{problem}</p> : error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
      <button type="submit" disabled={busy || !ready} className={button}>
        {t(busy ? "pair.connecting" : "pair.connect")}
      </button>
      {ownServer ? (
        <p className="mt-3 text-[13px] text-ink-secondary">
          {t("pair.noCode")} <code className="select-all rounded bg-inset px-1.5 py-0.5 text-[12px] text-ink">npx openmausbot pair</code>
        </p>
      ) : null}
      {emailOffered ? (
        <p className="mt-5 border-t border-hairline/40 pt-4 text-[13px] text-ink-secondary">
          {t("pair.invitedByEmail")}{" "}
          <button type="button" onClick={onUseEmail} className="text-accent underline">
            {t("pair.useEmail")}
          </button>
        </p>
      ) : null}
    </form>
  );
}

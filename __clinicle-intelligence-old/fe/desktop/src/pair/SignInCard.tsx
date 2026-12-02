import type { ReactNode } from "react";

import { t } from "../lib/i18n";
import type { SignInMethods } from "../lib/session";
import { NoPasswordHint, PasswordSignIn } from "./PasswordSignIn";
import { SignInProviders } from "./SignInProviders";
import { SignInTabs } from "./SignInTabs";
import type { SignInTab } from "./sign-in-tabs";

export interface SignInCardProps {
  version: string;
  platform: string;
  methods: SignInMethods;
  tab: SignInTab;
  onTab: (tab: SignInTab) => void;
  /** The pairing tab's intro, which changes as its email path moves along. */
  intro: string;
  label: string;
  codePanel: ReactNode;
  /** A Google or Microsoft sign-in that came back refused. */
  problem?: string | null;
  notice?: ReactNode;
}

function Divider() {
  return (
    <div className="mt-6 flex items-center gap-3" aria-hidden="true">
      <span className="h-px flex-1 bg-hairline/50" />
      <span className="cl-mono text-[11px] text-ink-secondary">{t("pair.or")}</span>
      <span className="h-px flex-1 bg-hairline/50" />
    </div>
  );
}

/** The card on a server the person runs themselves: Google, Microsoft, then a password or a pairing code. */
export function SignInCard({ version, platform, methods, tab, onTab, intro, label, codePanel, problem, notice }: SignInCardProps) {
  // A clinic server's passwords are people's accounts: an email and a password, and a temporary one is changed here.
  const accounts = methods.accounts === true, password = methods.password || accounts;
  const shownIntro = tab === "code" ? intro : accounts ? t("pair.accounts.intro") : password ? t("pair.intro.password") : null;
  return (
    <>
      <h1 className="cl-display text-[28px] font-semibold tracking-tight">{t("pair.signIn")}</h1>
      <p className="cl-mono mt-1.5 text-[11px] text-ink-secondary">{t("pair.versionLine", { version, platform })}</p>
      {shownIntro ? <p className="mt-3 text-[14px] leading-relaxed text-ink-secondary">{shownIntro}</p> : null}
      {notice}
      {problem ? <p role="alert" className="mt-4 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[13px] text-danger">{problem}</p> : null}
      <SignInProviders methods={methods} />
      <Divider />
      <SignInTabs tab={tab} onTab={onTab} panel={tab === "code" ? codePanel : password ? <PasswordSignIn label={label} accounts={accounts} /> : <NoPasswordHint />} />
    </>
  );
}

import { t } from "../lib/i18n";
import { startOAuthSignIn, type OAuthProvider, type SignInMethods } from "../lib/session";

const PROVIDER_NAMES: Readonly<Record<OAuthProvider, string>> = { google: "Google", microsoft: "Microsoft" };

const providerButton = "flex h-11 w-full items-center justify-center gap-2.5 rounded-xl border border-hairline/60 bg-panel/80 px-4 text-[14px] font-medium text-ink transition-[opacity,transform] hover:bg-panel active:translate-y-px motion-reduce:transition-none motion-reduce:active:translate-y-0 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-accent/25 disabled:cursor-not-allowed disabled:opacity-55 disabled:active:translate-y-0";

/** The one line under the buttons naming the providers this server has no OAuth credentials for yet, or null. */
export function waitingNote(methods: SignInMethods): string | null {
  const waiting = (Object.keys(PROVIDER_NAMES) as OAuthProvider[]).filter((provider) => !methods[provider]);
  if (waiting.length === 2) return t("pair.oauthWaitingBoth");
  return waiting.length === 1 ? t("pair.oauthWaitingOne", { provider: PROVIDER_NAMES[waiting[0]!] }) : null;
}

function GoogleLogo() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-[18px] shrink-0">
      <path fill="#4285F4" d="M23.5 12.27c0-.85-.08-1.67-.22-2.45H12v4.64h6.45a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.57-5.17 3.57-8.81z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.96-1.07 7.94-2.92l-3.88-3c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.28v3.1A12 12 0 0 0 12 24z" />
      <path fill="#FBBC05" d="M5.29 14.28A7.2 7.2 0 0 1 4.91 12c0-.79.14-1.56.38-2.28v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.38l4.01-3.1z" />
      <path fill="#EA4335" d="M12 4.77c1.76 0 3.34.61 4.59 1.8l3.44-3.44A11.97 11.97 0 0 0 12 0 12 12 0 0 0 1.28 6.62l4.01 3.1C6.23 6.88 8.88 4.77 12 4.77z" />
    </svg>
  );
}

function MicrosoftLogo() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-[18px] shrink-0">
      <path fill="#F25022" d="M1 1h10.5v10.5H1z" />
      <path fill="#7FBA00" d="M12.5 1H23v10.5H12.5z" />
      <path fill="#00A4EF" d="M1 12.5h10.5V23H1z" />
      <path fill="#FFB900" d="M12.5 12.5H23V23H12.5z" />
    </svg>
  );
}

/** "Continue with Google" and "Continue with Microsoft": a provider this server has no credentials for is a disabled button. */
export function SignInProviders({ methods, start = startOAuthSignIn }: { methods: SignInMethods; start?: (provider: OAuthProvider) => void }) {
  const note = waitingNote(methods);
  return (
    <div className="mt-6 flex flex-col gap-2.5">
      <button type="button" disabled={!methods.google} onClick={() => start("google")} className={providerButton}>
        <GoogleLogo />
        {t("pair.google")}
      </button>
      <button type="button" disabled={!methods.microsoft} onClick={() => start("microsoft")} className={providerButton}>
        <MicrosoftLogo />
        {t("pair.microsoft")}
      </button>
      {note ? <p className="text-[13px] leading-relaxed text-ink-secondary">{note}</p> : null}
    </div>
  );
}

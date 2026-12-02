import type { IncomingMessage, ServerResponse } from "node:http";

import { json, readBody } from "../harness/http.ts";
import type { PasswordSignIn } from "../password-signin.ts";
import { PERSON_SESSION_PREFIX, scopesOf, type Person } from "../people-store.ts";
import { labelFromUserAgent, requestOrigin, requestSource, serializeSessionCookie } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";
import type { SupportLog } from "../support-log.ts";
import { userError } from "../user-errors.ts";

export const PASSWORD_SIGN_IN_PATH = "/api/auth/password";
/** Signed out: a first sign-in with a temporary password, or anyone who knows their current one. */
export const PASSWORD_CHANGE_PATH = "/api/auth/password/change";
const BUSY_RETRY_SECONDS = 5;

export interface PasswordSignInRouteDeps {
  cloudHome: boolean;
  passwordSignIn: PasswordSignIn;
  sessions: Pick<SessionRegistry, "beginAttempt" | "issue">;
  cookieName: string;
  environment(): unknown;
  /** False when this account may not sign in on this address (platform-address.ts): answered like a wrong password. */
  allows?(req: IncomingMessage, username: string): boolean;
  /** A refused sign-in, for the activity log: the address asked for and why (A§3.10). */
  refused?(email: string, reason: "wrong" | "temporary_expired"): void;
  /** Clinicle support's sign-ins and refused ones, for the owner (support-log.ts). */
  supportLog?: Pick<SupportLog, "signIn" | "signInRefused">;
}

export async function passwordSignInRoute(deps: PasswordSignInRouteDeps, req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
  if (method !== "POST" || (path !== PASSWORD_SIGN_IN_PATH && path !== PASSWORD_CHANGE_PATH)) return false;
  if (deps.cloudHome) {
    json(res, 403, { ...userError("serverError.cloud.personal"), code: "cloud_personal" });
    return true;
  }
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    json(res, 415, { error: "send the sign-in request as JSON (content-type: application/json)" });
    return true;
  }
  const { passwordSignIn, sessions } = deps;
  if (!passwordSignIn.enabled()) {
    json(res, 404, { ...userError("serverError.password.noPeople"), code: "no_people" });
    return true;
  }
  const source = requestSource(req);
  // The body first: a try is held only across the check itself, so a body that never finishes holds none (DECISIONS 112).
  const body = await readBody(req);
  const attempt = sessions.beginAttempt(source);
  if (!attempt.ok) {
    json(res, 429, { ...userError("serverError.signIn.tooMany", { seconds: Math.ceil(attempt.retryAfterMs / 1000) }), code: "too_many" });
    return true;
  }
  try {
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    // Refused here, the check runs for a name nobody has: the same work and answer as a wrong password, and no change.
    const given = text(body?.username);
    const username = given.trim() && deps.allows && !deps.allows(req, given) ? "-" : given;
    const checked = path === PASSWORD_CHANGE_PATH
      ? await passwordSignIn.change(username, text(body?.password), text(body?.newPassword))
      : await passwordSignIn.check(username, text(body?.password));
    if (!checked.ok) {
      const { reason } = checked;
      // Written once the answer is out, so a support address's refusal takes as long as anyone's.
      if ((reason === "wrong" || reason === "temporary_expired" || reason === "busy") && deps.supportLog) {
        const { supportLog } = deps;
        res.once("finish", () => supportLog.signInRefused(text(body?.username), reason));
      }
      if (reason === "missing") json(res, 400, { ...userError("serverError.password.missing"), code: "missing" });
      else if (reason === "busy") json(res, 429, { ...userError("serverError.signIn.tooMany", { seconds: BUSY_RETRY_SECONDS }), code: "too_many" });
      else if (reason === "change_required") json(res, 409, { ...userError("serverError.password.changeRequired"), code: "password_change_required" });
      else if (reason === "temporary_expired") {
        deps.refused?.(text(body?.username), reason);
        json(res, 401, { ...userError("serverError.password.temporaryExpired"), code: "temporary_expired" });
      }
      else if (reason === "weak") json(res, 400, { ...userError("serverError.password.weak"), code: "password_weak" });
      else if (reason === "same") json(res, 400, { ...userError("serverError.password.same"), code: "password_same" });
      else {
        attempt.failed(text(body?.username));
        deps.refused?.(text(body?.username), "wrong");
        console.warn(`password sign-in refused from ${source}`);
        json(res, 401, { ...userError("serverError.password.wrong"), code: "password_wrong" });
      }
      return true;
    }
    attempt.signedIn(checked.person.email);
    const label = text(body?.label).trim() || labelFromUserAgent(req.headers["user-agent"]);
    const issued = sessions.issue(personSession(checked.person, label));
    if (checked.person.role === "platform") deps.supportLog?.signIn(checked.person, issued.session);
    const secure = requestOrigin(req)?.startsWith("https://") === true;
    res.setHeader("set-cookie", serializeSessionCookie(deps.cookieName, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }));
    json(res, 200, { session: issued.session, environment: deps.environment() });
    return true;
  } finally {
    attempt.end();
  }
}

/** The platform admin's session carries no email: it is nobody in the clinic's lists, departments or conversations. */
function personSession(person: Person, label: string) {
  return { label, scopes: scopesOf(person.role), userId: `${PERSON_SESSION_PREFIX}${person.id}`, ...(person.role === "platform" ? {} : { email: person.email }) };
}

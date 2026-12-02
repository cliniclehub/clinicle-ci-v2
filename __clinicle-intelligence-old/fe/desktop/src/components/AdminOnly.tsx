import type { ReactNode } from "react";

import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { peopleHere, useViewer } from "@/lib/viewer";
import type { LocaleKey } from "@/locales";
import { useTeamPeople } from "@/state/team-people";

/** What only an admin may use: anyone else reads why instead of controls the server would refuse. A team's member is
 * shown neither: what isn't theirs to change is left out. */
export function AdminOnly({ children, note = "settings.adminOnly.change" }: { children: ReactNode; note?: LocaleKey }) {
  const team = useTeamPeople() !== null;
  // A clinic account's staff, like a team's member, is shown none of what isn't theirs to change.
  const person = peopleHere(useViewer());
  if (useOwnerOrAdmin() === true) return children;
  return team || person ? null : <p data-admin-only className="text-[13px] text-ink-secondary">{t(note)}</p>;
}

import { useEffect, useState } from "react";
import { appVersion } from "@/lib/app-links";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { skillsLibraryEnabled } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";
export { useSettingsPlace, type PlaceKind, type SettingsPlace } from "./settings-place";
import { useAdvancedMode } from "@/lib/interface-mode";
import { railShown, usePlaces, type RailPlace } from "@/lib/places";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { can, conversationsPrivate, headsOf, isOwner, peopleHere, useViewer } from "@/lib/viewer";
import { useStore } from "@/state/store";
import { teamRolesWanted, useTeamRoles } from "@/state/team-roles";
import { workspacesAvailable } from "../WorkspacesSection";
import { api } from "@/state/api";
import type { LicenseAccess } from "./pages/LicensingPage";
import type { SettingsContext } from "./settings-index";

export function useSettingsContext(): SettingsContext {
  const { state } = useStore();
  const advanced = useAdvancedMode();
  const admin = useOwnerOrAdmin() === true;
  const viewer = useViewer();
  const clinic = peopleHere(viewer);
  const places = usePlaces();
  const known = useKnownPlaceCount();
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  const client = ogb?.remoteClient?.active === true;
  const cloud = state.config?.cloudHome === true;
  const team = Boolean(state.config?.team);
  const desktop = Boolean(ogb);
  const [licensing, setLicensing] = useState(false);
  useEffect(() => {
    if (cloud || client || viewer.kind !== "person") return;
    const controller = new AbortController();
    void api<LicenseAccess>("/api/licensing/access", { signal: controller.signal, timeoutMs: 5000 })
      .then(access => { if (!controller.signal.aborted) setLicensing(access.read === true); })
      .catch(() => { if (!controller.signal.aborted) setLicensing(false); });
    return () => controller.abort();
  }, [cloud, client, viewer]);
  const roles = useTeamRoles(teamRolesWanted(state.config, { desktop, client, person: clinic }));
  return {
    desktop,
    here: pageIsThisComputer(),
    home: pageIsThisComputer() || Boolean(ogb?.home),
    cloud,
    team,
    client,
    admin,
    clinic,
    owner: isOwner(viewer),
    // A head of department (the session says so at once), or a manager the departments listing names (Team Cloud).
    manager: !admin && (headsOf(viewer).length > 0 || Boolean(roles && !roles.admin && roles.teams.length > 0)),
    accessView: clinic && can(viewer, "access.view"),
    conversationsPrivate: conversationsPrivate(viewer),
    places: known > 1 || (!ogb?.environments && railShown(places)),
    plan: desktop ? Boolean(ogb?.cloudAccount || (ogb?.cloudPlan && cloud)) : cloud && !team && admin,
    organization: Boolean(ogb?.organization) && !client,
    environments: Boolean(ogb?.environments),
    installations: workspacesAvailable(state.config),
    licensing: !cloud && !client && viewer.kind === "person" && licensing,
    skills: skillsLibraryEnabled(state.config),
    advanced,
  };
}

/** How many places this app knows (a hidden rail's included), from main's environments list. */
function useKnownPlaceCount(): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const environments = window.ogb?.remoteClient?.active ? undefined : window.ogb?.environments;
    if (!environments) return;
    let alive = true;
    void environments.state().then((next) => { if (alive) setCount(next?.environments?.length ?? 0); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return count;
}

export interface OtherPlace {
  key: string;
  name: string;
  kind: RailPlace["kind"];
  color: string | null;
  open: () => void;
}

/** The person's other places, in rail order: from the rail where this page has it, else from this computer's list of
 * environments (the window's own rail keeps its list to itself). */
export function useOtherPlaces(page?: string): OtherPlace[] {
  const { places } = usePlaces();
  const [listed, setListed] = useState<OtherPlace[]>([]);
  const environments = typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.environments;
  useEffect(() => {
    if (!environments || places.length > 0) return;
    let alive = true;
    void environments.state().then((state) => {
      if (!alive || !state) return;
      setListed(state.environments.filter((entry) => entry.id !== state.activeId).map((entry) => ({
        key: entry.id,
        name: entry.kind === "local" && !entry.dataDir ? t("rail.thisComputer") : entry.name,
        kind: entry.kind === "remote" ? "cloud" as const : "computer" as const,
        color: entry.color ?? null,
        open: () => void environments.switch(entry.id),
      })));
    }).catch(() => {});
    return () => { alive = false; };
  }, [environments, places.length]);
  const open = typeof window === "undefined" ? undefined : window.ogb?.workspaces?.open;
  if (places.length > 0) {
    return places.filter((place) => !place.active).map((place) => ({
      key: place.id, name: place.name, kind: place.kind, color: place.color ?? null, open: () => void open?.(place.id),
    }));
  }
  // A Cloud's page in the desktop window can't read the rail's list, but This computer is always on it.
  const openComputer = typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.rail?.openComputer;
  if (listed.length === 0 && openComputer && !pageIsThisComputer()) {
    return [{ key: "computer", name: t("rail.thisComputer"), kind: "computer", color: null, open: () => void openComputer(page).catch(() => {}) }];
  }
  return listed;
}

export const versionLine = (version = appVersion()): string => t("settings.overview.version", { version });

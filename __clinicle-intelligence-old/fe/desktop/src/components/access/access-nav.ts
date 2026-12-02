// Which role the Roles page has open, which person's permissions People has open, and the filters "See in Activity" hands
// to Activity (spec §C-3.14): kept outside the pages so they survive a visit to another page.
import { useSyncExternalStore } from "react";

import type { ActivityFilters } from "@/lib/activity";

let selectedRole = "";
let personOpen = "";
let activityPrefill: Pick<ActivityFilters, "what" | "from" | "to"> | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const notify = () => { for (const listener of listeners) listener(); };

export function selectRole(id: string): void {
  if (id === selectedRole) return;
  selectedRole = id;
  notify();
}

export function useSelectedRole(): string {
  return useSyncExternalStore(subscribe, () => selectedRole, () => "");
}

/** Opens a person's Permissions page over People ("" closes it). */
export function openPerson(id: string): void {
  if (id === personOpen) return;
  personOpen = id;
  notify();
}

export const getOpenPerson = (): string => personOpen;

let personHolders = 0;
/** A person's page holds itself open while it is mounted; the last one to unmount closes it after the commit, so StrictMode's
 * unmount-and-mount again (and a switch to another person) keeps it open. Returns the release, for an effect's cleanup. */
export function holdPerson(): () => void {
  personHolders += 1;
  return () => {
    personHolders -= 1;
    queueMicrotask(() => { if (personHolders === 0) openPerson(""); });
  };
}

export function usePersonOpen(): string {
  return useSyncExternalStore(subscribe, getOpenPerson, getOpenPerson);
}

/** "See in Activity": the people filter and the day of the change, read by Activity when it opens, then cleared. */
export function setActivityPrefill(filters: NonNullable<typeof activityPrefill>): void {
  activityPrefill = filters;
}

export const peekActivityPrefill = (): typeof activityPrefill => activityPrefill;

export function takeActivityPrefill(): typeof activityPrefill {
  const taken = activityPrefill;
  activityPrefill = null;
  return taken;
}

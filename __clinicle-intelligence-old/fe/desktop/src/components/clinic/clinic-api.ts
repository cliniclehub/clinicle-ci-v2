// The clinic's people routes (A§3.6, K2) as typed calls; no state. The server decides who may call each one.
import type { ClinicRole, PeopleListing, WirePerson } from "../../../../../be/ai/shared/clinic";
import type { ImportPlan } from "../../../../../be/ai/shared/people-import";
import { api } from "@/state/api";

const send = (method: "POST" | "PATCH", body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

export interface TemporaryAnswer { temporaryPassword: string; expiresAt: number }

export const listPeople = (): Promise<PeopleListing> => api<PeopleListing>("/api/people");

export const createPerson = (body: { email: string; name?: string; role: Exclude<ClinicRole, "owner">; departments: string[] }) =>
  api<TemporaryAnswer & { person: WirePerson }>("/api/people", send("POST", body));

export const changePerson = (id: string, body: { role?: "admin" | "staff"; status?: "active" | "disabled" }) =>
  api<{ person: WirePerson }>(`/api/people/${id}`, send("PATCH", body));

export const resetPassword = (id: string) => api<TemporaryAnswer>(`/api/people/${id}/password-reset`, send("POST", {}));

export const transferOwner = (personId: string) => api<{ owner: WirePerson }>("/api/people/owner", send("POST", { personId }));

export const saveClinicPolicy = (clinic: { approvalDefault?: string; approvalCeiling?: string }) =>
  api("/api/config", send("PATCH", { clinic }));

/** The staff-list check (P5 §3.6): the file as base64 and the operator's choices; nothing is saved on the server. */
export const checkStaffList = (body: { file: string; pilotDepartments: string[]; adminRoles: string[]; ownerRow?: number }) =>
  api<{ plan: ImportPlan }>("/api/people/import/dry-run", send("POST", body));

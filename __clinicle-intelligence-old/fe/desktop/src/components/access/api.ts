// The routes of /api/access the screens call (spec §C-3.11 A1 to A16) as typed calls; no state. The server decides who may
// call each one and why not.
import type { AccessCatalog, ApiToolRow, BoxChange, BulkChange, BulkResult, Delegation, DelegationsPage, DepartmentRequest, PersonAccess, RoleDetail, RoleHistory, RolePerson, RoleSummary } from "../../../../../be/ai/shared/access";
import type { PeopleListing } from "../../../../../be/ai/shared/clinic";
import type { ImportPlan, RoleMapping } from "../../../../../be/ai/shared/role-mapping";
import { api } from "@/state/api";

const send = (method: "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const getCatalog = () => api<AccessCatalog>("/api/access/catalog");
export const listRoles = () => api<{ roles: RoleSummary[] }>("/api/access/roles");
export const getRole = (id: string) => api<RoleDetail>(`/api/access/roles/${encodeURIComponent(id)}`);
export const createRole = (body: { name: string; description?: string; copyOf?: string }) => api<RoleDetail>("/api/access/roles", send("POST", body));
export const saveRole = (id: string, body: { version: string; name?: string; description?: string; boxes?: BoxChange[] }) =>
  api<RoleDetail>(`/api/access/roles/${encodeURIComponent(id)}`, send("PATCH", body));
export const deleteRole = (id: string) => api(`/api/access/roles/${encodeURIComponent(id)}`, send("DELETE"));
export const importRoles = (body: { mapping: RoleMapping; version?: string; dryRun?: true }) =>
  api<{ plan: ImportPlan; version: string; applied: boolean; held?: string[] }>("/api/access/roles/import", send("POST", body));
export const listApiTools = () => api<{ tools: ApiToolRow[] }>("/api/access/api-tools");
export const registerApiTool = (id: string, name: string) => api<ApiToolRow>(`/api/access/api-tools/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ name }) });
export const unregisterApiTool = (id: string) => api(`/api/access/api-tools/${encodeURIComponent(id)}`, send("DELETE"));
export const rolePeople = (id: string) => api<{ people: RolePerson[] }>(`/api/access/roles/${encodeURIComponent(id)}/people`);
export const roleHistory = (id: string, before?: string) =>
  api<RoleHistory>(`/api/access/roles/${encodeURIComponent(id)}/history${before ? `?before=${encodeURIComponent(before)}` : ""}`);
export const removeRoleFrom = (personId: string, roleId: string, version: string) =>
  api(`/api/access/people/${encodeURIComponent(personId)}`, send("PATCH", { version, roles: { remove: [roleId] } }));

const person = (id: string) => `/api/access/people/${encodeURIComponent(id)}`;
export const getMine = () => api<PersonAccess>("/api/access/me");
export const getPerson = (id: string) => api<PersonAccess>(person(id));
export const savePerson = (id: string, body: { version: string; roles?: { add?: string[]; remove?: string[] }; boxes?: BoxChange[] }) =>
  api<PersonAccess>(person(id), send("PATCH", body));
export const bulkEdit = (body: { people: string[]; change: BulkChange; dryRun?: true; expect?: string[] }) =>
  api<{ results: BulkResult[]; applied: boolean }>("/api/access/people/bulk", send("POST", body));

const request = (id: string) => `/api/access/requests/${encodeURIComponent(id)}`;
export const listRequests = () => api<{ requests: DepartmentRequest[] }>("/api/access/requests");
export const decideRequest = (id: string, verb: "approve" | "deny") => api(`${request(id)}/${verb}`, send("POST"));
export const withdrawRequest = (id: string) => api(request(id), send("DELETE"));

const delegations = "/api/access/delegations";
export const getDelegations = () => api<DelegationsPage>(delegations);
export const handOver = (body: { key: string; to: string; startsAt?: string; endsAt: string }) => api<{ delegation: Delegation }>(delegations, send("POST", body));
export const endHandOver = (id: string) => api(`${delegations}/${encodeURIComponent(id)}/revoke`, send("POST"));
export const setLongestHandOver = (maxDays: number) => api<{ maxDays: number }>(`${delegations}/limit`, send("PUT", { maxDays }));
export const listPeople = () => api<PeopleListing>("/api/people");

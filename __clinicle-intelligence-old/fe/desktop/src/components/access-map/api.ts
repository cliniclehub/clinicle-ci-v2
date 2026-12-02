import {
  ACCESS_MAP_APPLY_PATH, ACCESS_MAP_LAYOUT_PATH, ACCESS_MAP_PATH, ACCESS_MAP_PREVIEW_PATH,
  type AccessMapApplyInput, type AccessMapApplyResult, type AccessMapLayoutInput, type AccessMapPreviewInput, type AccessMapView,
  type PersonRoster,
} from "../../../../../be/ai/shared/access-map";
import { api, ApiError } from "@/state/api";

const send = <T>(path: string, method: string, body: unknown) => api<T>(path, { method, body: JSON.stringify(body) });

export const accessMapApi = {
  load: () => api<AccessMapView>(ACCESS_MAP_PATH),
  apply: (input: AccessMapApplyInput) => send<AccessMapApplyResult>(ACCESS_MAP_APPLY_PATH, "POST", input),
  saveLayout: (input: AccessMapLayoutInput) => send<unknown>(ACCESS_MAP_LAYOUT_PATH, "PUT", input),
  preview: (input: AccessMapPreviewInput) => send<PersonRoster>(ACCESS_MAP_PREVIEW_PATH, "POST", input),
};

const isView = (value: unknown): value is AccessMapView =>
  typeof value === "object" && value !== null && typeof (value as AccessMapView).revision === "string" && Array.isArray((value as AccessMapView).bots);

export function staleRefusal(error: unknown): { view: AccessMapView | null } | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  return { view: isView(error.body?.view) ? error.body.view : null };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

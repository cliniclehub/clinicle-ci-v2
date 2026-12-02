import { DataRoomError, FOLDER_MIME, type DriveFile } from "./errors.ts";
import type { ServiceAccountTokens } from "./google-auth.ts";

const API = "https://www.googleapis.com/drive/v3";
const ATTEMPTS = 5;
const BACKOFF_MS = [1000, 2000, 4000, 8000];
const RETRY_AFTER_MAX_MS = 60_000;
const BYTES_MAX = 50 * 1024 * 1024;
const FILE_FIELDS = "id,name,mimeType,modifiedTime,parents,size,md5Checksum,webViewLink";
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export interface DriveChange {
  fileId: string;
  removed: boolean;
  file?: DriveFile & { trashed: boolean };
}

export interface DriveClient {
  listTree(folderId: string, signal?: AbortSignal): Promise<{ folders: string[]; files: DriveFile[] }>;
  startPageToken(signal?: AbortSignal): Promise<string>;
  changes(pageToken: string, signal?: AbortSignal): Promise<{ changes: DriveChange[]; newStartPageToken: string }>;
  download(fileId: string, signal?: AbortSignal): Promise<Uint8Array>;
  export(fileId: string, mimeType: string, signal?: AbortSignal): Promise<Uint8Array>;
}

interface RawFile {
  id?: string;
  name?: string;
  mimeType?: string;
  modifiedTime?: string;
  parents?: string[];
  size?: string;
  md5Checksum?: string;
  webViewLink?: string;
  trashed?: boolean;
}

function toFile(raw: RawFile): DriveFile & { trashed: boolean } {
  const id = raw.id ?? "";
  const size = raw.size === undefined ? NaN : Number(raw.size);
  return {
    id, name: (raw.name ?? "").replace(BIDI_CONTROLS, ""), mimeType: raw.mimeType ?? "", modifiedTime: raw.modifiedTime ?? "", parents: raw.parents ?? [],
    ...(Number.isFinite(size) ? { size } : {}), ...(raw.md5Checksum ? { md5: raw.md5Checksum } : {}),
    link: driveLink(raw.webViewLink) ?? `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`,
    trashed: raw.trashed === true,
  };
}

function plain({ trashed: _trashed, ...file }: DriveFile & { trashed: boolean }): DriveFile {
  return file;
}

function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS) : null;
}

/** Drive's own https link, or undefined: the link becomes a clickable href in the app, so nothing else is taken. */
function driveLink(value: string | undefined): string | undefined {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && (url.hostname === "drive.google.com" || url.hostname === "docs.google.com") ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Anyone who can rename a file in the folder controls its name: direction controls are dropped so a name can't reorder
 * the text around it in a citation (the Knowledge Base refuses them in its own file names too). */
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

async function rateLimited(response: Response): Promise<boolean> {
  const body = await response.clone().json().catch(() => null) as { error?: { errors?: { reason?: string }[]; status?: string } } | null;
  return Boolean(body?.error?.errors?.some(({ reason }) => reason === "rateLimitExceeded" || reason === "userRateLimitExceeded"));
}

export function createDriveClient(deps: {
  tokens: ServiceAccountTokens;
  fetch: typeof fetch;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}): DriveClient {
  const random = deps.random ?? Math.random;

  /** One Drive call with the retry rules; returns an ok response or throws a DataRoomError. */
  async function call(path: string, params: Record<string, string>, signal: AbortSignal | undefined, scope: "folder" | "changes" | "file" = "file"): Promise<Response> {
    const url = `${API}/${path}?${new URLSearchParams({ supportsAllDrives: "true", ...params })}`;
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      let delay: number | null = null;
      try {
        const response = await deps.fetch(url, { headers: { authorization: `Bearer ${await deps.tokens.token(signal)}` }, ...(signal ? { signal } : {}) });
        if (response.ok) return response;
        if (response.status === 401 && !refreshed) {
          refreshed = true;
          deps.tokens.invalidate();
          attempt--;
          continue;
        }
        if (RETRYABLE_STATUS.has(response.status) || (response.status === 403 && await rateLimited(response))) {
          delay = retryAfterMs(response.headers.get("retry-after")) ?? 0;
        } else {
          throw mapStatus(response.status, scope);
        }
      } catch (error) {
        if (error instanceof DataRoomError || signal?.aborted) throw error;
        // A network failure: retried like a 503.
      }
      if (attempt >= ATTEMPTS) throw new DataRoomError("drive_unavailable");
      const base = BACKOFF_MS[attempt - 1]!;
      await deps.sleep(delay ? delay : base + random() * base * 0.25, signal);
    }
  }

  function mapStatus(status: number, scope: "folder" | "changes" | "file"): DataRoomError {
    if (scope === "changes" && (status === 400 || status === 404 || status === 410)) return new DataRoomError("page_token_invalid");
    if (status === 410) return new DataRoomError("page_token_invalid");
    if (status === 404) return new DataRoomError(scope === "folder" ? "folder_not_found" : "file_not_found");
    if (status === 401) return new DataRoomError("auth_refused");
    if (status === 403) return new DataRoomError("forbidden");
    return new DataRoomError("drive_unavailable");
  }

  async function bytes(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<Uint8Array> {
    const response = await call(path, params, signal);
    if (Number(response.headers.get("content-length")) > BYTES_MAX) throw new DataRoomError("too_large");
    let body: Uint8Array;
    try {
      body = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (signal?.aborted) throw error;
      // The connection dropped mid-body: Drive's side, not a damaged file, so the run stops and tries again later.
      throw new DataRoomError("drive_unavailable", { cause: error });
    }
    if (body.length > BYTES_MAX) throw new DataRoomError("too_large");
    return body;
  }

  async function json<T>(path: string, params: Record<string, string>, signal?: AbortSignal, scope?: "folder" | "changes" | "file"): Promise<T> {
    try {
      return await (await call(path, params, signal, scope)).json() as T;
    } catch (error) {
      if (error instanceof DataRoomError || signal?.aborted) throw error;
      throw new DataRoomError("drive_unavailable", { cause: error });
    }
  }

  return {
    async listTree(folderId, signal) {
      const root = await json<RawFile>(`files/${encodeURIComponent(folderId)}`, { fields: "id,mimeType,trashed" }, signal, "folder");
      if (root.mimeType !== FOLDER_MIME || root.trashed) throw new DataRoomError("folder_not_found");
      const folders = [folderId];
      const files: DriveFile[] = [];
      for (let next = 0; next < folders.length; next++) {
        let pageToken: string | undefined;
        do {
          const page = await json<{ files?: RawFile[]; nextPageToken?: string }>("files", {
            q: `'${folders[next]}' in parents and trashed=false`, pageSize: "1000", fields: `nextPageToken,files(${FILE_FIELDS})`,
            includeItemsFromAllDrives: "true", ...(pageToken ? { pageToken } : {}),
          }, signal);
          for (const raw of page.files ?? []) {
            const file = plain(toFile(raw));
            if (file.mimeType === FOLDER_MIME) { if (!folders.includes(file.id)) folders.push(file.id); } else files.push(file);
          }
          pageToken = page.nextPageToken;
        } while (pageToken);
      }
      return { folders, files };
    },
    async startPageToken(signal) {
      return (await json<{ startPageToken: string }>("changes/startPageToken", {}, signal)).startPageToken;
    },
    async changes(pageToken, signal) {
      const changes: DriveChange[] = [];
      for (;;) {
        const page = await json<{ nextPageToken?: string; newStartPageToken?: string; changes?: { fileId?: string; removed?: boolean; file?: RawFile }[] }>("changes", {
          pageToken, pageSize: "1000", includeRemoved: "true", includeItemsFromAllDrives: "true",
          fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS},trashed))`,
        }, signal, "changes");
        for (const change of page.changes ?? []) {
          changes.push({ fileId: change.fileId ?? change.file?.id ?? "", removed: change.removed === true, ...(change.file ? { file: toFile(change.file) } : {}) });
        }
        if (page.nextPageToken) pageToken = page.nextPageToken;
        else if (page.newStartPageToken) return { changes, newStartPageToken: page.newStartPageToken };
        else throw new DataRoomError("drive_unavailable");
      }
    },
    download: (fileId, signal) => bytes(`files/${encodeURIComponent(fileId)}`, { alt: "media" }, signal),
    export: (fileId, mimeType, signal) => bytes(`files/${encodeURIComponent(fileId)}/export`, { mimeType }, signal),
  };
}

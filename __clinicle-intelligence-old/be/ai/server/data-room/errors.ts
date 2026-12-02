export type DataRoomErrorCode =
  | "credentials_missing"
  | "credentials_invalid"
  | "auth_refused"
  | "folder_not_found"
  | "file_not_found"
  | "forbidden"
  | "page_token_invalid"
  | "drive_unavailable"
  | "coneshare_key_refused"
  | "coneshare_rooms_changed"
  | "coneshare_sync_running"
  | "coneshare_unavailable"
  | "coneshare_download_refused"
  | "too_large";

/** Written for admins: each says what to do. They never carry a key, a key path, a token or a file name. */
const MESSAGES: Record<DataRoomErrorCode, string> = {
  credentials_missing: "The Google service-account key file wasn't found. Check GOOGLE_SERVICE_ACCOUNT_FILE and restart.",
  credentials_invalid: "The Google service-account key file can't be used. Check that GOOGLE_SERVICE_ACCOUNT_FILE points to the JSON key downloaded for a service account.",
  auth_refused: "Google refused the service account's sign-in. Check that the key is still active and that the Drive API is enabled for its project.",
  folder_not_found: "Google Drive can't find the Data Room folder. Check GOOGLE_DRIVE_FOLDER_ID and that the folder is shared with the service account.",
  file_not_found: "A file in the Data Room was removed while it was being read.",
  forbidden: "Google Drive refused access. Share the Data Room folder with the service account, and check that the Drive API is enabled.",
  page_token_invalid: "Google Drive no longer remembers where the last sync stopped, so the next sync starts over.",
  drive_unavailable: "Google Drive can't be reached right now. The next sync will try again.",
  coneshare_key_refused: "Coneshare did not accept this API key. Check that it is active and has read access.",
  coneshare_rooms_changed: "The key does not have access to all selected rooms. Check the key and select rooms again.",
  coneshare_sync_running: "Wait for the current sync to finish, then save the connection.",
  coneshare_unavailable: "Coneshare sync failed. Check the room IDs, key and connection.",
  coneshare_download_refused: "Coneshare refused the file download.",
  too_large: "A file is too large to read.",
};

export class DataRoomError extends Error {
  readonly code: DataRoomErrorCode;
  constructor(code: DataRoomErrorCode, options?: ErrorOptions) {
    super(MESSAGES[code], options);
    this.name = "DataRoomError";
    this.code = code;
  }
}

export function dataRoomMessage(code: string): string {
  return MESSAGES[code as DataRoomErrorCode] ?? "The last sync failed.";
}

/** `download-refused`: Drive refused this one file (its owner turned off downloads for viewers, or it is over the export limit). */
export type SkipReason = "unsupported-type" | "no-text" | "layout-unavailable" | "unreadable" | "too_large" | "download-refused";

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  parents: string[];
  size?: number;
  md5?: string;
  link: string;
  location?: string;
}

export const FOLDER_MIME = "application/vnd.google-apps.folder";

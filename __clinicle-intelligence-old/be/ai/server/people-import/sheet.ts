// A staff list of the management system's shape read into rows (docs/features/roles-and-access/SPEC-P34.md P5 §3.2):
// the header row is found by its names in the first rows, and only `# Sl`, `User name`, `User role`, `Department` and
// `Status` are copied into a row. The parser converts every cell, mobile and date ones too, but those values are dropped
// here and a cell it cannot convert makes the whole file import_unreadable. Before the workbook is parsed (S34-8), each
// entry the zip's central directory lists is inflated from the bytes in memory with a cap on what it really unzips to,
// and the parser used reads that same directory. No error carries cell text: a parser's own message is dropped.
import { inflateRawSync } from "node:zlib";

import { PEOPLE_MAX } from "../people-store.ts";

export const IMPORT_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const IMPORT_ZIP_ENTRIES_MAX = 200;
export const IMPORT_UNZIPPED_MAX_BYTES = 20 * 1024 * 1024;
export const HEADER_SCAN_ROWS = 10;
export const ROLE_TEXT_MAX = 400;

export interface SheetRow {
  /** 1-based, as Excel shows it. */
  row: number;
  serial: string | null;
  name: string;
  roleText: string;
  department: string;
  status: string | null;
}
export interface StaffSheet { sheet: string; headerRow: number; rows: SheetRow[]; blankRows: number }

export type SheetErrorCode = "import_too_large" | "import_unreadable" | "import_no_header" | "import_too_many_rows";
const SHEET_ERROR: Record<SheetErrorCode, string> = {
  import_too_large: "the file is too large for a staff list",
  import_unreadable: "the file is not a readable .xlsx workbook",
  import_no_header: "no header row with User name, User role and Department in the first 10 rows",
  import_too_many_rows: `the list has more than ${PEOPLE_MAX} people`,
};
export class SheetError extends Error {
  readonly code: SheetErrorCode;
  constructor(code: SheetErrorCode) {
    super(SHEET_ERROR[code]);
    this.name = "SheetError";
    this.code = code;
  }
}

const header = (cell: unknown) => typeof cell === "string" ? cell.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase() : "";
const text = (cell: unknown) => cell === null || cell === undefined ? "" : String(cell).normalize("NFKC").trim();

/**
 * The end-of-central-directory record and the entries it lists: too many, or too much once really unzipped, is too large.
 * It walks the directory as read-excel-file/universal's unzip (fflate) does, and inflates each entry's bytes with an output
 * cap, so a size the directory or a local header understates cannot get past it.
 */
function checkZip(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new SheetError("import_unreadable");
  // A zip64 archive is never a staff list's size.
  if (end >= 20 && view.getUint32(end - 20, true) === 0x07064b50) throw new SheetError("import_too_large");
  const entries = Math.max(view.getUint16(end + 8, true), view.getUint16(end + 10, true));
  if (entries > IMPORT_ZIP_ENTRIES_MAX) throw new SheetError("import_too_large");
  let at = view.getUint32(end + 16, true);
  let unzipped = 0;
  for (let index = 0; index < entries; index += 1) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) throw new SheetError("import_unreadable");
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const declared = view.getUint32(at + 24, true);
    if (unzipped + declared > IMPORT_UNZIPPED_MAX_BYTES) throw new SheetError("import_too_large");
    const local = view.getUint32(at + 42, true);
    if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) throw new SheetError("import_unreadable");
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + compressed > bytes.length) throw new SheetError("import_unreadable");
    if (method === 8) {
      let size: number;
      try {
        size = inflateRawSync(bytes.subarray(start, start + compressed), { maxOutputLength: IMPORT_UNZIPPED_MAX_BYTES - unzipped + 1 }).length;
      } catch (error) {
        throw new SheetError(error instanceof RangeError ? "import_too_large" : "import_unreadable");
      }
      // What it really unzips to counts, where that is more than the directory said.
      unzipped += Math.max(declared, size);
      if (unzipped > IMPORT_UNZIPPED_MAX_BYTES) throw new SheetError("import_too_large");
    } else if (method === 0) unzipped += declared;
    else throw new SheetError("import_unreadable");
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
}

export async function readStaffSheet(bytes: Uint8Array): Promise<StaffSheet> {
  if (bytes.length > IMPORT_FILE_MAX_BYTES) throw new SheetError("import_too_large");
  checkZip(bytes);
  // The universal build unzips through the central directory checkZip walked; the Node build streams the local headers.
  const { default: readXlsxFile } = await import("read-excel-file/universal");
  let sheets: Awaited<ReturnType<typeof readXlsxFile>>;
  try {
    sheets = await readXlsxFile(new Uint8Array(bytes).buffer);
  } catch {
    throw new SheetError("import_unreadable");
  }
  for (const { sheet, data } of sheets) {
    for (let index = 0; index < Math.min(HEADER_SCAN_ROWS, data.length); index += 1) {
      const names = data[index]!.map(header);
      const column = (name: string) => names.indexOf(name);
      const [name, role, department, serial, status] = ["user name", "user role", "department", "# sl", "status"].map(column) as [number, number, number, number, number];
      if (name < 0 || role < 0 || department < 0) continue;
      const rows: SheetRow[] = [];
      let blankRows = 0;
      for (let at = index + 1; at < data.length; at += 1) {
        const cells = data[at]!;
        const row: SheetRow = {
          row: at + 1, serial: serial < 0 ? null : text(cells[serial]) || null, name: text(cells[name]), roleText: text(cells[role]),
          department: text(cells[department]), status: status < 0 ? null : text(cells[status]) || null,
        };
        if (!row.name && !row.roleText && !row.department) blankRows += 1;
        else if (rows.push(row) > PEOPLE_MAX) throw new SheetError("import_too_many_rows");
      }
      return { sheet, headerRow: index + 1, rows, blankRows };
    }
  }
  throw new SheetError("import_no_header");
}

// Word, Excel and PowerPoint files are zip archives. Before any library inflates one, its central directory is read for
// how many entries it holds and how large they say they are: a small file that claims gigabytes is refused here, and one
// that lies about its sizes is stopped by its process's memory cap.
import { Refused } from "./text.ts";

/** Far more parts than any real document has (a workbook of 200 sheets holds a few hundred). */
export const ZIP_ENTRIES_MAX = 20_000;
/** Inflated XML of a 30 MB Office file is rarely above a few hundred MB. */
export const ZIP_BYTES_MAX = 512 * 1024 ** 2;

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL_ENTRY = 0x02014b50;
const U32_MAX = 0xffffffff;

export interface ZipSummary {
  entries: number;
  bytes: number;
}

function endOfDirectory(view: DataView): number {
  for (let at = view.byteLength - 22; at >= Math.max(0, view.byteLength - 22 - 0xffff); at--) {
    if (view.getUint32(at, true) === EOCD) return at;
  }
  throw new Refused("unreadable");
}

/** The entry count and summed inflated size the archive declares; throws Refused("unreadable") for what is not a zip. */
export function zipSummary(bytes: Uint8Array): ZipSummary {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const end = endOfDirectory(view);
    let entries = view.getUint16(end + 10, true);
    let offset = view.getUint32(end + 16, true);
    if ((entries === 0xffff || offset === U32_MAX) && end >= 20 && view.getUint32(end - 20, true) === ZIP64_LOCATOR) {
      const zip64 = Number(view.getBigUint64(end - 12, true));
      if (view.getUint32(zip64, true) !== ZIP64_EOCD) throw new Refused("unreadable");
      entries = Number(view.getBigUint64(zip64 + 32, true));
      offset = Number(view.getBigUint64(zip64 + 48, true));
    }
    if (entries > ZIP_ENTRIES_MAX) return { entries, bytes: 0 };
    let total = 0;
    for (let index = 0; index < entries; index++) {
      if (view.getUint32(offset, true) !== CENTRAL_ENTRY) throw new Refused("unreadable");
      let size = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      if (size === U32_MAX) size = zip64Size(view, offset + 46 + nameLength, extraLength);
      total += size;
      offset += 46 + nameLength + extraLength + commentLength;
    }
    return { entries, bytes: total };
  } catch (error) {
    if (error instanceof Refused) throw error;
    throw new Refused("unreadable");
  }
}

/** The ZIP64 extra field's first value is the inflated size when the 32-bit field holds its marker. */
function zip64Size(view: DataView, extra: number, length: number): number {
  for (let at = extra; at + 4 <= extra + length;) {
    const id = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    if (id === 0x0001 && size >= 8) return Number(view.getBigUint64(at + 4, true));
    at += 4 + size;
  }
  return U32_MAX;
}

/** Refuses an archive past either cap before it is inflated. */
export function guardZip(bytes: Uint8Array): void {
  const { entries, bytes: inflated } = zipSummary(bytes);
  if (entries > ZIP_ENTRIES_MAX || inflated > ZIP_BYTES_MAX) throw new Refused("too-much-text");
}

// SPEC-P34.md P5 §4 tests 1 to 6 and 4b: reading a staff list of the management system's shape, made-up people only.
import { default as readXlsxFile } from "read-excel-file/universal";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { STAFF_LIST_HEADER, STAFF_LIST_NAMES, STAFF_LIST_PRIVATE, staffListFixture, staffListRows, xlsxOf } from "../testing/xlsx-fixture.ts";
import { buildZip } from "../testing/zip-fixture.ts";
import { IMPORT_FILE_MAX_BYTES, readStaffSheet, SheetError } from "./sheet.ts";

vi.mock("read-excel-file/universal", { spy: true });
beforeEach(() => {
  vi.mocked(readXlsxFile).mockClear();
});

const codeOf = async (bytes: Uint8Array) => {
  try {
    await readStaffSheet(bytes);
  } catch (error) {
    expect(error).toBeInstanceOf(SheetError);
    for (const text of [...STAFF_LIST_NAMES, "Kestrel Lantern"]) expect((error as Error).message).not.toContain(text);
    return (error as SheetError).code;
  }
  return "read";
};

describe("readStaffSheet", () => {
  it("1: finds the header on row 2 under a title row, and columns by name when they are reordered", async () => {
    const sheet = await readStaffSheet(staffListFixture());
    expect(sheet).toMatchObject({ sheet: "Sheet1", headerRow: 2 });
    expect(sheet.rows[0]).toEqual({ row: 3, serial: "1", name: "Test Person 01", roleText: "Super Admin", department: "General Manager", status: "Active" });
    const order = [3, 6, 2, 0, 1];
    const reordered = xlsxOf(staffListRows().map((row) => order.map((index) => row[index] ?? null)), "Staff");
    const again = await readStaffSheet(reordered);
    expect(again).toMatchObject({ sheet: "Staff", headerRow: 2 });
    expect(again.rows).toEqual(sheet.rows);
    const spaced = await readStaffSheet(xlsxOf([["  USER   Name ", "user role", "DEPARTMENT"], ["A Test", "Nurse", "NURSE"]]));
    expect(spaced.rows).toEqual([{ row: 2, serial: null, name: "A Test", roleText: "Nurse", department: "NURSE", status: null }]);
  });

  it("2: no header in the first 10 rows is import_no_header, and so is a header on row 11", async () => {
    expect(await codeOf(xlsxOf([["Name", "Role", "Department"], ["A Test", "Nurse", "NURSE"]]))).toBe("import_no_header");
    const titled = (titles: number) => xlsxOf([...Array.from({ length: titles }, (_, index) => [`title ${index}`]), STAFF_LIST_HEADER, [1, "A Test", "Nurse", "NURSE"]]);
    expect((await readStaffSheet(titled(9))).headerRow).toBe(10);
    expect(await codeOf(titled(10))).toBe("import_no_header");
  });

  it("3: a damaged zip, a .docx and plain text are import_unreadable, and the error quotes no cell", async () => {
    const whole = staffListFixture();
    expect(await codeOf(whole.subarray(0, Math.floor(whole.length / 2)))).toBe("import_unreadable");
    const docx = buildZip([
      { name: "[Content_Types].xml", data: `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
      { name: "word/document.xml", data: "<w:document><w:body><w:p><w:r><w:t>Kestrel Lantern</w:t></w:r></w:p></w:body></w:document>" },
    ]);
    expect(await codeOf(docx)).toBe("import_unreadable");
    expect(await codeOf(new TextEncoder().encode("Test Person 01,Nurse,NURSE\n"))).toBe("import_unreadable");
  });

  it("4: a file over 2 MiB is import_too_large, and 5,001 data rows are import_too_many_rows", async () => {
    expect(await codeOf(new Uint8Array(IMPORT_FILE_MAX_BYTES + 1))).toBe("import_too_large");
    const many = xlsxOf([STAFF_LIST_HEADER, ...Array.from({ length: 5_001 }, (_, index) => [index + 1, `Test Person ${index}`, "Nurse", "NURSE"])]);
    expect(await codeOf(many)).toBe("import_too_many_rows");
  });

  it("4b: a zip declaring over 20 MiB uncompressed, or over 200 entries, is import_too_large before the workbook is parsed", async () => {
    const big = buildZip([{ name: "xl/worksheets/sheet1.xml", data: "<worksheet/>", declaredBytes: 21 * 1024 * 1024 }]);
    expect(await codeOf(big)).toBe("import_too_large");
    const crowded = buildZip(Array.from({ length: 201 }, (_, index) => ({ name: `xl/part${index}.xml`, data: "<x/>" })));
    expect(await codeOf(crowded)).toBe("import_too_large");
    // The directory's sizes are not trusted: what an entry really inflates to is counted, and inflating stops at the cap.
    const lying = buildZip([{ name: "xl/worksheets/sheet1.xml", data: Buffer.alloc(21 * 1024 * 1024, 0x20), declaredBytes: 100 }]);
    expect(lying.length).toBeLessThan(IMPORT_FILE_MAX_BYTES);
    expect(await codeOf(lying)).toBe("import_too_large");
    expect(readXlsxFile).not.toHaveBeenCalled();
    await readStaffSheet(staffListFixture());
    expect(readXlsxFile).toHaveBeenCalledTimes(1);
    const honest = buildZip([{ name: "xl/worksheets/sheet1.xml", data: Buffer.alloc(11 * 1024 * 1024, 0x20) }]);
    expect(await codeOf(honest), "11 MiB that says so is under the cap").toBe("import_unreadable");
    expect(readXlsxFile).toHaveBeenCalledTimes(2);
  });

  it("5: never returns a mobile number or a date", async () => {
    const text = JSON.stringify(await readStaffSheet(staffListFixture()));
    for (const value of [...STAFF_LIST_PRIVATE, "05000000", "2026", "PM"]) expect(text).not.toContain(value);
  });

  it("6: counts and skips blank rows, and gives # Sl numbers back as strings", async () => {
    const sheet = await readStaffSheet(staffListFixture());
    expect(sheet.blankRows).toBe(1);
    expect(sheet.rows).toHaveLength(12);
    expect(sheet.rows.map(({ row }) => row)).not.toContain(12);
    expect(sheet.rows.map(({ serial }) => serial)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "8", "9", "10", "11"]);
    expect(sheet.rows.find(({ row }) => row === 8)!.department).toBe("reception");
  });
});

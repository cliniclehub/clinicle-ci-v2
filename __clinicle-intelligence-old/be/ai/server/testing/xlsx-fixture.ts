// A one-sheet .xlsx workbook for tests: inline-string and number cells, null for an empty one (data-room/sync.test.ts's
// builder, generalised).
import { buildZip } from "./zip-fixture.ts";

const column = (index: number): string => (index >= 26 ? column(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + (index % 26));

export function xlsxOf(rows: (string | number | null)[][], sheet = "Sheet1"): Uint8Array {
  const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>${body}`;
  const escape = (text: string) => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/"/gu, "&quot;").replace(/\t/gu, "&#9;");
  const cell = (value: string | number | null, at: string) => value === null ? ""
    : typeof value === "number" ? `<c r="${at}"><v>${value}</v></c>`
    : `<c r="${at}" t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>`;
  const cells = rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, `${column(c)}${r + 1}`)).join("")}</row>`).join("");
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
  const officeRels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  return buildZip([
    { name: "[Content_Types].xml", data: xml(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`) },
    { name: "_rels/.rels", data: xml(`<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${officeRels}/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { name: "xl/workbook.xml", data: xml(`<workbook xmlns="${main}" xmlns:r="${officeRels}"><sheets><sheet name="${escape(sheet)}" sheetId="1" r:id="rId1"/></sheets></workbook>`) },
    { name: "xl/_rels/workbook.xml.rels", data: xml(`<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${officeRels}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`) },
    { name: "xl/worksheets/sheet1.xml", data: xml(`<worksheet xmlns="${main}"><sheetData>${cells}</sheetData></worksheet>`) },
  ]);
}

export const STAFF_LIST_HEADER = ["# Sl", "User name", "User role", "Department", "Mobile number", "Created date", "Status"];
/** Made-up people only (SPEC-P34.md P5 §4): the role names are the management system's, nothing here is personal. */
export const STAFF_LIST_NAMES = ["Test Person 01", "Test Person 02", "Test Person 03", "Test Person 04", "Test Person 05", "Test Person 06",
  "فاطمة تجربة", "سالم اختبار", "Test Person 09", "Test Person 10", "Test Person 11"];
export const STAFF_LIST_PRIVATE = ["0500000001", "0500000007", "0500000010", "11/22/2026 14:04 PM", "11/23/2026 09:15 AM"];

/** A title row, the header on row 2, then rows 3 to 15: row 11 repeats row 10, row 12 is blank. */
export function staffListRows(options: { sameName?: boolean } = {}): (string | number | null)[][] {
  const [n1, n2, n3, n4, n5, n6, n7, n8, n9, n10, n11] = STAFF_LIST_NAMES;
  const [m1, m7, m10, d1, d2] = STAFF_LIST_PRIVATE;
  return [
    ["User_List-2000-01-01", null, null, null, null, null, null],
    STAFF_LIST_HEADER,
    [1, n1!, "Super Admin", "General Manager", m1!, d1!, "Active"],
    [2, n2!, "SysAdminManager", "IT", "0500000002", d1!, "Active"],
    [3, n3!, "SysAdmin", "IT", "0500000003", d1!, "Active"],
    [4, n4!, "Reception SupervisorReception", "RECEPTION", "0500000004", d2!, "Active"],
    [5, n5!, "Store ManagerSecretary", "FINANCE", "0500000005", d2!, "Active"],
    [6, n6!, "CoordinatorCoordinator", "reception ", "0500000006", d2!, "Active"],
    [7, n7!, "Accountant", "FINANCE", m7!, d2!, "Active"],
    [8, n8!, "Reception", "CALL CENTER", "0500000008", d2!, "Active"],
    [8, n8!, "Reception", "CALL CENTER", "0500000008", d2!, "Active"],
    [null, null, null, null, null, null, null],
    [9, n9!, "Nurse", "NURSE", null, d2!, "Active"],
    [10, options.sameName ? n9! : n10!, "Accountant", "FINANCE", m10!, d2!, "Active"],
    [11, n11!, "", "RECEPTION", "0500000011", d2!, "Active"],
  ];
}
export const staffListFixture = (options: { sameName?: boolean } = {}): Uint8Array => xlsxOf(staffListRows(options));

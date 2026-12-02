const TABLE_ROW = /^\|.*\|$/u;
const TABLE_RULE = /^\|(?:\s*:?-{3,}:?\s*\|)+$/u;

export function csvRecords(text: string): string[] {
  const records: string[] = [];
  let pending = "";
  // Whether `pending` holds an odd count of `"`, kept line by line: a quote that never closes leaves it open to the end.
  let open = false;
  for (const line of text.replace(/\r\n?/gu, "\n").split("\n")) {
    pending = pending ? `${pending}\n${line}` : line;
    if ((line.match(/"/gu)?.length ?? 0) % 2) open = !open;
    if (!open) {
      if (pending.trim()) records.push(pending.trim());
      pending = "";
    }
  }
  if (pending.trim()) records.push(pending.trim());
  return records;
}

export function csvFields(record: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < record.length; index++) {
    const char = record[index]!;
    if (quoted) {
      if (char === '"' && record[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"' && !field.trim()) {
      quoted = true;
      field = "";
    } else if (char === ",") {
      fields.push(field.trim());
      field = "";
    } else {
      field += char;
    }
  }
  fields.push(field.trim());
  return fields;
}

export function tableCells(row: string): string[] {
  return row.slice(1, -1).split("|").map((cell) => cell.trim());
}

export function labelledRow(header: string[], cells: string[]): string {
  const pairs = cells.map((cell, index) => [header[index] || `Column ${index + 1}`, cell.replace(/\s+/gu, " ")] as const)
    .filter(([, cell]) => cell);
  return pairs.map(([name, cell]) => `${name}: ${cell}`).join("; ");
}

export function labelledCsvPassage(passage: string): string {
  const [header, ...rows] = csvRecords(passage);
  if (!header || !rows.length) return passage;
  const names = csvFields(header);
  return rows.map((row) => labelledRow(names, csvFields(row))).join("\n");
}

export function isTableStart(lines: string[], index: number): boolean {
  return TABLE_ROW.test(lines[index] ?? "") && TABLE_RULE.test((lines[index + 1] ?? "").replace(/\s+/gu, ""));
}

export function labelledTables(passage: string): string {
  const lines = passage.split("\n");
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (!isTableStart(lines, index)) {
      out.push(lines[index]!);
      continue;
    }
    const header = tableCells(lines[index]!);
    index += 2;
    for (; index < lines.length && TABLE_ROW.test(lines[index]!); index++) out.push(labelledRow(header, tableCells(lines[index]!)));
    index--;
  }
  return out.join("\n");
}

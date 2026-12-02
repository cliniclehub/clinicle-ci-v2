// The staff-list check's plan (docs/features/roles-and-access/SPEC-P34.md P5 §3.4): what importing a list of the
// management system's shape would do, as counts, sheet row numbers, department names and role names only. No field holds
// a person's name, mobile or date. Built by people-import/plan.ts, printed by `openmausbot people import FILE --dry-run`.
export interface ImportPlan {
  sheet: { name: string; headerRow: number; dataRows: number; blankRows: number };
  people: {
    kept: number; repeatedRows: number[]; inactiveInSource: number;
    sameName: { rows: number[] }[]; missingName: number[]; nameTooLong: number[]; noDepartment: number;
  };
  departments: { sheetName: string; people: number; match: "existing" | "create" | "invalid"; existingName?: string; pilot: boolean; full?: true }[];
  roles: {
    /** `roleId` null: an admin role name only, not a clinic role. */
    known: { name: string; roleId: string | null; people: number }[];
    unsplit: { text: string; people: number; rows: number[] }[];
    ambiguous: { text: string; people: number; rows: number[] }[];
    repeatedInCell: number; noRole: number;
    /** The role mapping file's saved aliases, when the clinic has any: the people each gives its roles to (they count under
     * `known` too). `broken`: a role it names was deleted, or a clinic role took its name, so it gives nothing (blocking). */
    aliases?: { name: string; people: number; broken?: true }[];
  };
  /** `ownerRowInvalid`: the owner row given is not a kept person's row (blocking, `owner_row_invalid`). */
  top: { owner: { row: number; department: string; roles: string[]; ownerAlreadySet: boolean } | null; ownerRowInvalid?: true; admins: { rows: number[] } };
  accounts: { existing: number; wouldCreate: number; active: number; held: number };
  /** The sum of the blocking problems. */
  blocking: number;
  /** A row list or a group list was cut at 50 entries. A role text over 400 characters, or a department name over 60, ends in "…". */
  truncated?: true;
  apply: { available: false; code: "import_needs_usernames" };
}

import { expect, it } from "vitest";

import { deidentify } from "./deidentify.ts";
import { KEEP_MATRIX, NOT_REMOVED, PHI_MATRIX } from "./deidentify-matrix.ts";

it("masks labelled patient identifiers in English and Arabic", () => {
  const cases: [string, string][] = [
    ["Patient: Layla Haddad was admitted on 2026-03-14 with chest pain.", "Patient: [NAME] was admitted on [DATE] with chest pain."],
    ["PATIENT NAME: John A. Smith; MRN: 00482913; DOB: 12/03/1980; Address: 14 Olaya Street, Riyadh 12211", "PATIENT NAME: [NAME]; MRN: [MRN]; DOB: [DOB]; Address: [ADDRESS]"],
    ["Name: Sara Al Qahtani; MRN: A-77812; Diagnosis: Type 2 diabetes", "Name: [NAME]; MRN: [MRN]; Diagnosis: Type 2 diabetes"],
    ["اسم المريض: محمد العتيبي، رقم الملف: 5521873، تاريخ الميلاد: 1975-06-02", "اسم المريض: [NAME]، رقم الملف: [MRN]، تاريخ الميلاد: [DOB]"],
    ["Mrs. Fatima Noor was discharged.", "Mrs. [NAME] was discharged."],
    ["Iqama number 2345678901, passport no. K1234567, IBAN SA03 8000 0000 6080 1016 7519", "Iqama number [ID], passport no. [ID], IBAN [IBAN]"],
    ["Born on 3 March 1990 in Jeddah. Next of kin: Omar Haddad", "Born on [DOB] in Jeddah. Next of kin: [NAME]"],
  ];
  for (const [text, masked] of cases) expect(deidentify(text).text).toBe(masked);
});

it("keeps clinical content, staff names, drug names and lowercase mentions of patients", () => {
  for (const text of [
    "Name: Paracetamol; Dose: 500 mg; Route: oral",
    "The patient must fast for 8 hours. Patient: the patient was stable.",
    "Normal WBC is 4500 – 11000 cells.",
    "Iqama number is required at registration.",
    "Policy effective date: 2026-03-14",
  ]) expect(deidentify(text).text).toBe(text);
});

it("counts what it removed and is stable when run twice", () => {
  const text = "Patient: Layla Haddad; MRN: 00482913; email layla@example.test; phone 050-1234567; IBAN SA03 8000 0000 6080 1016 7519";
  const once = deidentify(text);
  expect(once.found).toEqual({ name: 1, mrn: 1, email: 1, phone: 1, iban: 1 });
  expect(deidentify(once.text)).toEqual({ text: once.text, found: {} });
});

it("removes unlabelled and loosely labelled identifiers, including clinicians after Dr. or Nurse, and event dates", () => {
  expect(deidentify("Dr. Ahmed Saleh signed the note.").text).toBe("Dr. [NAME] signed the note.");
  for (const { text, identifiers } of PHI_MATRIX) {
    const masked = deidentify(text).text;
    for (const identifier of identifiers) expect(masked, text).not.toContain(identifier);
    expect(deidentify(masked).text, "stable when run twice").toBe(masked);
  }
});

it("leaves headings, policy text and drug tables that only look like the identifier shapes", () => {
  for (const text of KEEP_MATRIX) expect(deidentify(text).text).toBe(text);
});

it("ends a masked name at the sentence boundary", () => {
  expect(deidentify("Reviewed by Dr. Omar Nasser. Patients must fast for 8 hours.").text).toBe("Reviewed by Dr. [NAME]. Patients must fast for 8 hours.");
  expect(deidentify("Seen by Nurse Huda Salem. The patient must fast for eight hours.").text).toBe("Seen by Nurse [NAME]. The patient must fast for eight hours.");
  expect(deidentify("PATIENT NAME: John A. Smith; MRN: 00482913").text).toBe("PATIENT NAME: [NAME]; MRN: [MRN]");
});

it("documents shapes it does not remove: names in running text and Arabic names without a label or a nearby identifier", () => {
  for (const text of NOT_REMOVED) expect(deidentify(text).text).toBe(text);
});


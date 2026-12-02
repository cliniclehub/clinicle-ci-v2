// A held secret the chunker cut across passages (BLOCKERS M-1): no piece of it reaches a model, the embeddings, the
// vector store, a brief or a search, however many passages it runs over, and with nothing held nothing changes.
import { afterEach, describe, expect, it, vi } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { passagesForBrief } from "../chief-router/passages.ts";
import { setShadowHook } from "../shadow-hook.ts";
import { HeldSecrets } from "../vault-store.ts";
import {
  HOSTED_MASKING, HeldAcrossPassages, LOCAL_MASKING, answerFromKnowledge, heldCutSince, heldCutSinceTexts, heldInLabelledPassages, heldInRanking,
  knowledgePassageTexts, searchablePassages,
} from "./answer.ts";
import { prepareKnowledgeVectors } from "./embeddings.ts";
import { heldCutPassages } from "./held-cuts.ts";
import { unshadowedChunk } from "./store.ts";
import { collectionFor } from "./vector-store.ts";
import { createMemoryVectorStore } from "./vector-store.testing.ts";

const removals: Array<() => void> = [];
afterEach(() => { while (removals.length) removals.pop()!(); });

/** The Vault's scrubber (the real HeldSecrets) over values that can be held at any moment. */
function vault() {
  const values: string[] = [];
  const stored = { version: 0, secretValues: () => values };
  const held = new HeldSecrets(stored);
  let scrubs = 0;
  removals.push(addHeldSecretScrubber((text) => { scrubs++; return held.scrub(text); }, () => held.state()));
  return { hold: (value: string) => { values.push(value); stored.version++; }, scrubs: () => scrubs };
}

/** A PEM private key: base64 lines of 64 under its armour. */
function pem(bodyChars: number, seed: number, head = "") {
  let state = seed >>> 0;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let body = "";
  for (let index = 0; index < bodyChars; index++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    body += alphabet[Math.floor((state / 2 ** 32) * 64)];
  }
  return { body, key: `-----BEGIN ${head ? "RSA " : ""}PRIVATE KEY-----\n${head}${body.match(/.{1,64}/gu)!.join("\n")}\n-----END ${head ? "RSA " : ""}PRIVATE KEY-----` };
}

const PHRASE = "correct horse battery staple";
/** Whether any piece of `value` (a run of `size` of its characters) shows in `text`. */
const pieceOf = (value: string, text: string, size = 6) => {
  for (let at = 0; at + size <= value.length; at++) if (text.includes(value.slice(at, at + size))) return true;
  return false;
};
const filler = (count: number) => Array.from({ length: count }, (_, index) => `Ward round ${index} starts after the morning handover.`).join(" ");
/** A file whose cut falls inside `value`: one sentence longer than a passage, so the chunker cuts it at a space, with
 * the value where the cut falls; prose before and after. */
function cutAcross(value: string, name = "notes.txt") {
  const clause = (count: number) => Array.from({ length: count }, (_, index) => `ward round ${index} starts after handover`).join(", ");
  for (let words = 20; words < 80; words++) {
    const text = `${filler(6)}\n\nThe ${clause(words)} and the admin passphrase is ${value} and it rotates monthly with ${clause(40)}.\n\n${filler(6)}`;
    const passages = unshadowedChunk(name, text);
    if (!passages.some((passage) => passage.includes(value)) && passages.some((passage) => pieceOf(value, passage))) return passages;
  }
  throw new Error("no cut inside the value");
}
const doc = (passages: string[], name = "notes.txt", id = "f1") => ({ id, name, passages }) as never;
const quotes = (documents: never[], masking = HOSTED_MASKING) => searchablePassages(documents, masking).map(({ passage, quote }) => ({ passage, quote }));

function embedder(during: (call: number) => void = () => {}) {
  const bodies: string[] = [];
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    bodies.push(String(init?.body));
    during(bodies.length);
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({ embeddings: input.map((_, index) => [1, index % 3, 0]) });
  });
  return { send, bodies };
}
let port = 31000;
const url = () => `http://127.0.0.1:${port++}/api/embed`;
const rows = (store: ReturnType<typeof createMemoryVectorStore>) => [...(store.collections.get(collectionFor("qwen3-embedding:0.6b"))?.values() ?? [])];

describe("heldCutPassages", () => {
  it("finds nothing with nothing held, or a value held inside one text", () => {
    const texts = ["The admin passphrase is correct horse", "battery staple and it rotates monthly."];
    expect(heldCutPassages(texts)).toEqual(new Set());
    vault().hold("rotates monthly");
    expect(heldCutPassages(texts)).toEqual(new Set());
  });

  it("finds the texts a value runs into across a space, inside a word, a line break, a tab or a CRLF", () => {
    vault().hold(PHRASE);
    vault().hold("Qx7Plo-Zeta-4471");
    vault().hold("alpha\tbravo-77");
    vault().hold("line one.\r\nline two");
    expect(heldCutPassages(["Intro.", "The passphrase is correct horse", "battery staple here.", "Outro."])).toEqual(new Set([1, 2]));
    expect(heldCutPassages(["key Qx7Pl", "o-Zeta-4471 end", "next"])).toEqual(new Set([0, 1]));
    expect(heldCutPassages(["a", "b alpha", "bravo-77 c"])).toEqual(new Set([1, 2]));
    expect(heldCutPassages(["x line one.", "line two y", "z"])).toEqual(new Set([0, 1]));
  });

  it("finds a value cut by different kinds of cut over any number of texts", () => {
    vault().hold("-----BEGIN PRIVATE KEY-----\\nMIIEabc\\ndefGHI\\nend-----");
    vault().hold("Proc-Type: 4,ENCRYPTED\nDEK-Info: AES\n\nMIIEzz\nyy");
    expect(heldCutPassages(["intro -----BEGIN PRIVATE", "KEY-----\\nMIIEa", "bc\\ndefGHI\\nen", "d----- outro", "next"])).toEqual(new Set([0, 1, 2, 3]));
    expect(heldCutPassages(["Proc-Type: 4,ENCRYPTED\nDEK-Info: AES", "MIIEzz", "yy and more", "next"])).toEqual(new Set([0, 1, 2]));
  });

  it("finds every text a long value runs over, and each of several values, among many texts", () => {
    const long = Array.from({ length: 60 }, (_, index) => `K${index}x${(index * 7919) % 1000}`).join("");
    vault().hold(long);
    vault().hold(PHRASE);
    const texts = Array.from({ length: 300 }, (_, index) => `Passage ${index} about ward rounds.`);
    const third = Math.ceil(long.length / 3);
    texts.splice(100, 3, `tail ${long.slice(0, third)}`, long.slice(third, 2 * third), `${long.slice(2 * third)} head`);
    texts[250] = "The passphrase is correct horse";
    texts[251] = "battery staple here.";
    expect([...heldCutPassages(texts)].sort((a, b) => a - b)).toEqual([100, 101, 102, 250, 251]);
  });

  it("finds exactly the texts a value runs across, however many cuts it runs across", () => {
    vault().hold("Zq9-Wx8");
    const texts: string[] = Array.from({ length: 400 }, (_, index) => (index % 2 ? "Wx8 then Zq9-" : "Zq9-"));
    expect(heldCutPassages(texts).size).toBe(400);
    texts[399] = "done";
    texts[200] = "a break";
    expect([...heldCutPassages(texts)].sort((a, b) => a - b)).toEqual(Array.from({ length: 400 }, (_, index) => index).filter((index) => ![200, 201, 398, 399].includes(index)));
  });

  it("reads a CSV's passages without the header each repeats, as a cell escapes a quote, and whitespace as cut or collapsed", () => {
    vault().hold("Qx7Plo99");
    expect(heldCutPassages(["id,code\n1,Qx7P", "id,code\nlo99,2"])).toEqual(new Set([0, 1]));
    vault().hold('pa"ss-Zq81xY');
    expect(heldCutPassages(['id,code\n1,"pa""ss-', 'id,code\nZq81xY",2'])).toEqual(new Set([0, 1]));
    vault().hold("Blue Horse 42");
    // as stored the whitespace differs from the value's
    expect(heldCutPassages(["Door code Blue", "Horse\t\t42 opens it."])).toEqual(new Set([0, 1]));
    // and as a file is prepared: left out, which keeps the shadow and the bridge from it
    const passages = ["Door code Blue", "Horse\t\t42 opens it.", "Ward rounds start at eight."];
    expect(quotes([doc(passages)]).map(({ passage }) => passage)).toEqual([3]);
    expect(heldInRanking("When do ward rounds start?", [doc(passages)], HOSTED_MASKING)).toBe(true);
  });

  it("leaves every text out while a scrubber holding a value cannot list what it masks (fails closed)", () => {
    removals.push(addHeldSecretScrubber((text) => text.replaceAll("Zq9-Wx8", HELD_SECRET_MASK), () => ({ generation: 1, holds: true })));
    expect(heldCutPassages(["one", "two", "three"])).toEqual(new Set([0, 1, 2]));
    expect(heldCutPassages(["only one"])).toEqual(new Set());
    removals.pop()!();
    removals.push(addHeldSecretScrubber((text) => text.replaceAll("Zq9-Wx8", HELD_SECRET_MASK)));
    expect(heldCutPassages(["one", "two"])).toEqual(new Set([0, 1]));
  });

  it("searches a file without scrubbing it, once while the held secrets stay the same (finding: cost)", () => {
    const v = vault();
    for (let index = 0; index < 300; index++) v.hold(`Held-${index}-${(index * 7919) % 99991}-value`);
    const texts = Array.from({ length: 600 }, (_, index) => `Passage ${index} about ward rounds and the morning handover.`);
    texts[300] = "the key is Held-7-55433-";
    texts[301] = "value and more";
    const before = v.scrubs();
    expect(heldCutPassages(texts)).toEqual(new Set([300, 301]));
    expect(v.scrubs()).toBe(before);
    expect(heldCutPassages([...texts])).toBe(heldCutPassages(texts));
    v.hold("another-held-value");
    expect(heldCutPassages(texts)).toEqual(new Set([300, 301]));
  });
});

describe("a Knowledge Base file whose cut falls inside a held value", () => {
  it("is prepared without the passages the value runs into; the others keep their numbers", () => {
    const passages = cutAcross(PHRASE);
    expect(passages.length).toBeGreaterThan(2);
    const before = quotes([doc(passages)]);
    vault().hold(PHRASE);
    for (const masking of [HOSTED_MASKING, LOCAL_MASKING]) {
      const after = quotes([doc(passages)], masking);
      expect(after.some(({ quote }) => pieceOf(PHRASE, quote))).toBe(false);
      const cut = passages.findIndex((passage) => pieceOf(PHRASE, passage));
      expect(after.map(({ passage }) => passage)).toEqual(passages.map((_, index) => index + 1).filter((passage) => passage !== cut + 1 && passage !== cut + 2));
      if (masking === HOSTED_MASKING) expect(after).toEqual(before.filter(({ passage }) => passage !== cut + 1 && passage !== cut + 2));
    }
  });

  it("cut inside a word, or over more than two passages, leaves out each passage it runs into", () => {
    const token = Array.from({ length: 600 }, (_, index) => `Tk${(index * 7919) % 9973}`).join("");
    expect(token.length).toBeGreaterThan(2 * 1100);
    const passages = unshadowedChunk("keys.txt", `${filler(18)} The deploy key is ${token} for staging. ${filler(40)}`);
    const into = passages.flatMap((passage, index) => (pieceOf(token, passage, 12) ? [index + 1] : []));
    expect(into.length).toBeGreaterThan(2);
    vault().hold(token);
    const after = quotes([doc(passages, "keys.txt")]);
    expect(after.some(({ quote }) => pieceOf(token, quote, 12))).toBe(false);
    expect(after.length).toBe(passages.length - into.length);
  });

  it("changes nothing when nothing is held or what is held is elsewhere", () => {
    const passages = cutAcross(PHRASE);
    const plain = quotes([doc(passages)]);
    const v = vault();
    expect(quotes([doc(passages)])).toEqual(plain);
    v.hold("rotates monthly");
    expect(quotes([doc(passages)])).toEqual(plain.map(({ passage, quote }) => ({ passage, quote: quote.replace("rotates monthly", HELD_SECRET_MASK) })));
  });

  it("is never embedded or stored in pieces (P6), and keeps the shadow and the bridge from it", async () => {
    const passages = cutAcross(PHRASE);
    vault().hold(PHRASE);
    const texts = knowledgePassageTexts([doc(passages)], true);
    const e = embedder();
    const store = createMemoryVectorStore();
    await prepareKnowledgeVectors(url(), texts, { send: e.send, store });
    expect(pieceOf(PHRASE, e.bodies.join(""))).toBe(false);
    expect(rows(store).some(({ text }) => pieceOf(PHRASE, text))).toBe(false);
    expect(rows(store)).toHaveLength(passages.length - 2);
    expect(heldInRanking("When does it rotate?", [doc(passages)], HOSTED_MASKING)).toBe(true);
  });

  it("never reaches a model in an answer, nor a brief", async () => {
    const passages = cutAcross(PHRASE);
    vault().hold(PHRASE);
    const prompts: string[] = [];
    await answerFromKnowledge("When does ward round 30 start, and what comes after handover?", [doc(passages)], async (prompt) => { prompts.push(prompt); return "{}"; }).catch(() => undefined);
    expect(prompts.length).toBeGreaterThan(0);
    expect(pieceOf(PHRASE, prompts.join("\n"))).toBe(false);
    const brief = passagesForBrief("ward round 30 starts after handover", [{ id: "f1", name: "notes.txt", passages }] as never, true);
    expect(pieceOf(PHRASE, brief)).toBe(false);
  });
});

describe("a held key the chunker cut with different kinds of cut (finding: mixed cuts)", () => {
  it("in a service-account JSON, as its JSON-escaped form: every passage it runs into is left out, and the shadow is kept from it", () => {
    const { body, key } = pem(1600, 7);
    const escaped = JSON.stringify(key).slice(1, -1);
    for (const before of [0, 3, 6, 9, 12]) {
      const text = `${filler(before)}\n\n{\n"type": "service_account",\n"project_id": "demo-proj",\n"private_key": "${escaped}",\n"client_email": "x@demo-proj.example"\n}\n\n${filler(5)}`;
      const passages = unshadowedChunk("runbook.txt", text);
      expect(passages.some((passage) => passage.includes(escaped))).toBe(false);
      removals.splice(0).forEach((remove) => remove());
      vault().hold(key);
      const kept = quotes([doc(passages, "runbook.txt")]);
      expect(kept.some(({ quote }) => pieceOf(body, quote.replace(/\\n/gu, ""), 24))).toBe(false);
      // the passages before and after the key are kept
      expect(kept.length).toBe(passages.filter((passage) => !pieceOf(escaped, passage, 8)).length);
      const brief = passagesForBrief("private key service account demo-proj", [{ id: "f1", name: "runbook.txt", passages }] as never, true);
      expect(pieceOf(body, brief.replace(/\\n/gu, ""), 24)).toBe(false);
      expect(heldInRanking("private key?", [doc(passages, "runbook.txt")], HOSTED_MASKING)).toBe(true);
    }
  });

  it("as an encrypted PEM pasted as it is, cut at its blank line and at a line break", () => {
    const { body, key } = pem(1700, 9, "Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0F1E2D3C4B5A69788796A5B4C3D2E1F0\n\n");
    let checked = 0;
    for (let before = 0; before < 40; before++) {
      const passages = unshadowedChunk("runbook.txt", `${filler(before >> 1)}${"x".repeat((before & 1) * 20)}\n\n${key}\n\n${filler(4)}`);
      if (passages.some((passage) => passage.includes(key))) continue;
      removals.splice(0).forEach((remove) => remove());
      vault().hold(key);
      expect(quotes([doc(passages, "runbook.txt")]).some(({ quote }) => pieceOf(body, quote.replace(/\n/gu, ""), 24))).toBe(false);
      checked++;
    }
    expect(checked).toBeGreaterThan(10);
  });
});

describe("a value cut across passages and held after they were prepared", () => {
  it("is not sent by the vector job's later batches, nor stored from the batch it was held during", async () => {
    const passages = cutAcross(PHRASE);
    const library = [...Array.from({ length: 30 }, (_, index) => `Earlier passage ${index} on ward rounds.`), ...passages];
    const texts = knowledgePassageTexts([doc(library)], true);
    const v = vault();
    const e = embedder((call) => { if (call === 1) v.hold(PHRASE); });
    const store = createMemoryVectorStore();
    await prepareKnowledgeVectors(url(), texts, { send: e.send, store });
    expect(pieceOf(PHRASE, e.bodies.slice(1).join(""))).toBe(false);
    expect(rows(store).some(({ text }) => pieceOf(PHRASE, text))).toBe(false);

    // held while the batch that holds its pieces is embedded: sent before it was held, but not stored
    const w = vault();
    const store2 = createMemoryVectorStore();
    const f = embedder((call) => { if (call === 2) w.hold("Ottervale Basalt Ninefold"); });
    const later = cutAcross("Ottervale Basalt Ninefold");
    await prepareKnowledgeVectors(url(), knowledgePassageTexts([doc([...Array.from({ length: 30 }, (_, index) => `Earlier ${index} rounds.`), ...later])], true), { send: f.send, store: store2 });
    expect(pieceOf("Ottervale Basalt Ninefold", f.bodies[1]!)).toBe(true);
    expect(rows(store2).some(({ text }) => pieceOf("Ottervale Basalt Ninefold", text))).toBe(false);
  });

  it("in a long CSV cell is not sent by the vector job's later batches nor stored, with the caller's check (finding: CSV vector job)", async () => {
    const value = "Ottervale Basalt Ninefold";
    let passages: string[] | undefined;
    for (let words = 100; words < 260 && !passages; words++) {
      const cell = `${Array.from({ length: words }, (_, index) => `note${index}`).join(" ")} passphrase ${value} rotates ${Array.from({ length: 150 }, (_, index) => `tail${index}`).join(" ")}`;
      const rows = ["id,owner,notes", ...Array.from({ length: 40 }, (_, index) => `${index},Ward ${index},short note ${index}`), `99,Admin,"${cell}"`];
      const cut = unshadowedChunk("staff.csv", rows.join("\n"));
      if (!cut.some((passage) => passage.includes(value)) && cut.some((passage) => pieceOf(value, passage))) passages = cut;
    }
    const documents = [doc(Array.from({ length: 40 }, (_, index) => `Earlier passage ${index} on ward rounds.`), "early.txt", "f0"), doc(passages!, "staff.csv", "f2")];
    const texts = knowledgePassageTexts(documents, true);
    expect(texts.filter((text) => pieceOf(value, text)).length).toBe(2);
    const v = vault();
    const e = embedder((call) => { if (call === 1) v.hold(value); });
    const store = createMemoryVectorStore();
    await prepareKnowledgeVectors(url(), texts, { send: e.send, store, heldCut: heldCutSinceTexts(documents, HOSTED_MASKING) });
    expect(e.bodies.length).toBeGreaterThan(1);
    expect(pieceOf(value, e.bodies.slice(1).join(""))).toBe(false);
    expect(rows(store).some(({ text }) => pieceOf(value, text))).toBe(false);
    expect(rows(store).length).toBeGreaterThan(30);
  });

  it("fails the next call of a question (heldCutSince), and only for a value cut across that it did not see", () => {
    const passages = cutAcross(PHRASE);
    const v = vault();
    v.hold("Ottervale Basalt Ninefold"); // held, nowhere in the file
    const check = heldCutSince([doc(passages)], HOSTED_MASKING);
    expect(check).not.toThrow();
    v.hold("rotates monthly"); // held since, inside one passage: masked as it is sent
    expect(check).not.toThrow();
    v.hold(PHRASE);
    expect(check).toThrow(HeldAcrossPassages);
    // a question that began with it held left those passages out: nothing new to refuse
    expect(heldCutSince([doc(passages)], HOSTED_MASKING)).not.toThrow();
  });
});

const sentences = (count: number) => Array.from({ length: count }, (_, index) => `ward round ${index} dose nurse chart after clinic bed.`).join(" ");
/** A CSV whose long quoted cell the chunker cuts, with `value` (its quotes doubled, as a CSV writes them) whole in a
 * passage that continues the cell: that passage starts with the repeated header and text whose opening quote is in the
 * passage before. */
function continued(value: string) {
  const written = value.replace(/"/gu, '""');
  for (let lead = 10; lead < 60; lead++) {
    const cell = `${sentences(lead)} The vault passphrase is ${written} for the night shift. ${sentences(10)}`;
    const passages = unshadowedChunk("staff.csv", ["id,owner,notes", "1,Ward 1,short", `99,Admin,"${cell}"`, "100,Ward 2,after"].join("\n"));
    const at = passages.findIndex((passage) => passage.includes(written));
    if (at > 0 && passages[at]!.startsWith("id,owner,notes\n") && !passages[at]!.split("\n")[1]!.startsWith("99,")) return { passages, at };
  }
  throw new Error("no continuation holds the value");
}
/** A CSV of two or more passages with `value` whole inside a quoted cell of one row. */
function cellOf(value: string) {
  const rows = ["id,owner,notes", ...Array.from({ length: 60 }, (_, index) => `${index},Ward ${index},short note ${index} for the ward round`), `99,Admin,"door ${value.replace(/"/gu, '""')} end"`];
  const passages = unshadowedChunk("staff.csv", rows.join("\n"));
  expect(passages.length).toBeGreaterThan(1);
  return { passages, at: passages.findIndex((passage) => passage.includes("99,Admin")) };
}
const shown = (text: string) => /Kestrel9|Lantern/u.test(text);
const without = (passages: string[], at: number) => passages.map((_, index) => index + 1).filter((passage) => passage !== at + 1);

describe("a held value one passage holds whole that labelling parts or rewrites (findings: CSV continuation and cell)", () => {
  const cases: Array<[string, string, (value: string) => { passages: string[]; at: number }]> = [
    ["a comma, in a cell's continuation", "Kestrel9,Harbour!Lantern", continued],
    ["a quote, in a cell's continuation", 'Kestrel9"Harbour"Lantern', continued],
    ["a comma and a quote, in a cell's continuation", 'Kestrel9,"Harbour"!Lantern', continued],
    ["a line break, in a quoted cell", "Kestrel9 Harbour\nLantern Quay77", cellOf],
    ["two spaces, in a quoted cell", "Kestrel9  Harbour  Lantern", cellOf],
  ];

  it.each(cases)("%s: that passage is not prepared, and no piece reaches a quote, a brief or the vector job's texts", (_, value, file) => {
    const { passages, at } = file(value);
    const documents = [doc(passages, "staff.csv")];
    const before = quotes(documents);
    vault().hold(value);
    for (const masking of [HOSTED_MASKING, LOCAL_MASKING]) {
      const after = quotes(documents, masking);
      expect(after.map(({ passage }) => passage)).toEqual(without(passages, at));
      expect(after.some(({ quote }) => shown(quote))).toBe(false);
    }
    expect(quotes(documents)).toEqual(before.filter(({ passage }) => passage !== at + 1));
    expect(shown(passagesForBrief("vault passphrase door night shift", documents, true))).toBe(false);
    expect(knowledgePassageTexts(documents, true).some(shown)).toBe(false);
  });

  it.each(cases)("%s: keeps the shadow and the Ask bridge from the library, searched or not", (_, value, file) => {
    const { passages } = file(value);
    vault().hold(value);
    // `searched: []`: a superseded file is prepared for no question, and is still sent as stored
    expect(heldInRanking("Who is on the ward?", [doc(passages, "staff.csv")], HOSTED_MASKING, { searched: [] })).toBe(true);
    expect(heldInLabelledPassages([{ name: "staff.csv", passages }])).toBe(true);
    expect(heldInLabelledPassages([{ name: "staff.csv", passages: [passages.find((passage) => shown(passage))!] }])).toBe(true);
  });

  it("is seen where a cut parts it across two passages, which neither passage shows alone", () => {
    vault().hold("Kestrel9-Lantern");
    const passages = ["The door word tonight is Kestrel9-", "Lantern, until the morning round."];
    expect(heldInLabelledPassages([{ name: "ward.txt", passages }])).toBe(true);
    for (const passage of passages) expect(heldInLabelledPassages([{ name: "ward.txt", passages: [passage] }])).toBe(false);
  });

  it("is seen as stored where labelling drops it: the name of an empty column, which the bridge would hand over", () => {
    vault().hold("Kestrel9-Lantern");
    expect(heldInLabelledPassages([{ name: "staff.csv", passages: ["id,Kestrel9-Lantern\n1,\n2,", "id,Kestrel9-Lantern\n3,"] }])).toBe(true);
  });

  it("held after the passages were prepared, fails the question's next call and is not sent by the vector job", async () => {
    const value = "Kestrel9,Harbour!Lantern";
    const { passages } = continued(value);
    const documents = [doc(Array.from({ length: 30 }, (_, index) => `Earlier passage ${index} on ward rounds.`), "early.txt", "f0"), doc(passages, "staff.csv", "f2")];
    const texts = knowledgePassageTexts(documents, true);
    expect(texts.some(shown)).toBe(true);
    const v = vault();
    const check = heldCutSince(documents, HOSTED_MASKING);
    const since = heldCutSinceTexts(documents, HOSTED_MASKING);
    const e = embedder((call) => { if (call === 1) v.hold(value); });
    const store = createMemoryVectorStore();
    await prepareKnowledgeVectors(url(), texts, { send: e.send, store, heldCut: since });
    expect(e.bodies.length).toBeGreaterThan(1);
    expect(shown(e.bodies.slice(1).join(""))).toBe(false);
    expect(rows(store).some(({ text }) => shown(text))).toBe(false);
    expect(check).toThrow(HeldAcrossPassages);
  });

  it("split at a table cell's bar, or written with doubled quotes in a sheet read as text, is not prepared either", () => {
    vault().hold("Kestrel9|Lantern");
    expect(quotes([doc(["| id | code |\n| --- | --- |\n| 1 | Kestrel9|Lantern |", "Ward rounds start at eight."], "codes.md")]).map(({ passage }) => passage)).toEqual([2]);
    vault().hold('Kestrel9"Harbour');
    expect(quotes([doc(['Sheet: Staff\nid,code\n1,"Kestrel9""Harbour"'], "staff.xlsx")])).toEqual([]);
  });

  it("leaves a passage with a doubled quote out while a scrubber holding a value cannot list what it masks (fails closed)", () => {
    removals.push(addHeldSecretScrubber((text) => text.replaceAll('Kestrel9"Harbour', HELD_SECRET_MASK), () => ({ generation: 1, holds: true })));
    expect(quotes([doc(['id,code\n1,"Kestrel9""Harbour"'], "codes.csv")])).toEqual([]);
    expect(quotes([doc(["Ward rounds start at eight."])]).map(({ passage }) => passage)).toEqual([1]);
  });

  it("is never shown to the deidentify or redact shadows, which a prepared text's pieces would reach", () => {
    const value = "Kestrel9,Harbour!Lantern";
    const { passages } = continued(value);
    vault().hold(value);
    const seen: string[] = [];
    setShadowHook((library, input) => { if (library === "deidentify" || library === "redact") seen.push(String(input)); });
    removals.push(() => setShadowHook(null));
    searchablePassages([doc(passages, "staff.csv")], HOSTED_MASKING);
    searchablePassages([doc(passages, "staff.csv")], LOCAL_MASKING);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some(shown)).toBe(false);
  });

  it("keeps, masked, each passage whose labelling keeps the value as the scrubbers match it", () => {
    const v = vault();
    for (const value of ["Kestrel9,Harbour", 'Lantern"Quay77', "Ninefold Basalt", "Otter|vale"]) v.hold(value);
    const documents = [
      // whole cells of rows read from their start, a doubled quote elsewhere in the passage, and a table cell
      doc(['id,code,note\n1,"Kestrel9,Harbour",plain\n2,"Lantern""Quay77",\n3,Ninefold Basalt,"he said ""go"""'], "codes.csv", "f1"),
      doc(["| id | note |\n| --- | --- |\n| 1 | Ninefold Basalt |"], "codes.md", "f2"),
      doc(['She said "" and Ninefold Basalt, then Otter|vale.'], "notes.txt", "f3"),
    ];
    const after = quotes(documents, LOCAL_MASKING);
    expect(after).toHaveLength(3);
    expect(after.some(({ quote }) => /Kestrel9|Harbour|Lantern|Quay77|Ninefold|Otter/u.test(quote))).toBe(false);
    expect(after[0]!.quote.split(HELD_SECRET_MASK)).toHaveLength(4);
  });
});

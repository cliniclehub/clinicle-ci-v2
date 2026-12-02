// One held value inside or across another, whichever scrubber holds each: the three the server registers, registered
// as the server registers them (BLOCKERS row 37). Every value is made up.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { addHeldSecretScrubber, HELD_SECRET_MASK as M, heldSecretForms, placesOf, redactSecretsInText, scrubHeldSecrets, scrubHeldSecretsBeside } from "../shared/redact.ts";
import { GLOSSARY_QUERY_INSTRUCTION, ollamaEmbedder } from "./agent-platform/analytics/ollama.ts";
import { redactReportText } from "./devs-report.ts";
import { createEmailService } from "./email/service.ts";
import { LOCAL_MASKING, searchablePassages } from "./knowledge-base/answer.ts";
import { heldInRankInputs } from "./knowledge-base/embeddings.ts";
import { scrub as scrubWebhookText } from "./python-app/webhooks-owner.ts";
import { SecretVault } from "./secret-vault.ts";
import { HeldSecrets, secretForms } from "./vault-store.ts";

const removals: Array<() => void> = [];
const dirs: string[] = [];
afterEach(() => {
  for (const remove of removals.splice(0)) remove();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Kind = "mailbox" | "card" | "vault";
const KINDS: Kind[] = ["mailbox", "card", "vault"];
const ORDERS: Kind[][] = KINDS.flatMap((first) => KINDS.filter((second) => second !== first).map((second) => [first, second, KINDS.find((third) => third !== first && third !== second)!]));

function mailbox(passwords: readonly string[]) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-held-longest-"));
  dirs.push(dataDir);
  const email = createEmailService({ dataDir, publicOnly: false });
  const server = { host: "imap.shop.example", port: 993, secure: true };
  email.adopt(passwords.map((password, index) => ({ address: `box${index}@shop.example`, username: `box${index}`, password, imap: server, connectedAt: 1 })));
  return email;
}

function card(values: readonly string[]) {
  const vault = new SecretVault();
  for (const value of values) vault.mintRef({ botId: "atlas", threadId: "thread-1" }, "key", value);
  return vault;
}

function saved(passwords: readonly string[], codes: readonly string[] = []) {
  const held = new HeldSecrets({ version: 1, secretValues: () => [...passwords] });
  for (const code of codes) held.remember(code, "code");
  return held;
}

/** Registers the server's three scrubbers (index.ts, host/secret-cards.ts), in `order`. */
function server(holds: Partial<Record<Kind, readonly string[]>>, codes: readonly string[] = [], order: readonly Kind[] = KINDS) {
  const email = mailbox(holds.mailbox ?? []);
  const vault = card(holds.card ?? []);
  const held = saved(holds.vault ?? [], codes);
  const register: Record<Kind, () => () => void> = {
    mailbox: () => addHeldSecretScrubber((text) => email.scrub(text), email.heldState, email.heldTexts),
    card: () => addHeldSecretScrubber((text) => vault.scrub(text), () => vault.heldState(), () => vault.texts()),
    vault: () => addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()),
  };
  for (const kind of order) removals.push(register[kind]());
  return { email, vault, held };
}

const SHORT = "Amber-River-19";
const LONG = `Old-${SHORT}-Falcon-Quay`;
/** Runs into SHORT's end, so neither contains the other. */
const ACROSS = "River-19-Lantern-Row";

describe("one scrubber holding a value inside, or across, another it holds", () => {
  const each: Array<[Kind, (values: string[]) => (text: string) => string]> = [
    ["mailbox", (values) => mailbox(values).scrub],
    ["card", (values) => { const vault = card(values); return (text) => vault.scrub(text); }],
    ["vault", (values) => { const held = saved(values); return (text) => held.scrub(text); }],
  ];

  it.each(each)("masks the longer one whole, whichever was saved first: %s", (_kind, scrubber) => {
    for (const values of [[SHORT, LONG], [LONG, SHORT]]) {
      expect(scrubber(values)(`a ${LONG} b ${SHORT} c`)).toBe(`a ${M} b ${M} c`);
    }
  });

  it.each(each)("leaves no part of two values that overlap where they meet: %s", (_kind, scrubber) => {
    for (const values of [[SHORT, ACROSS], [ACROSS, SHORT]]) {
      expect(scrubber(values)(`a ${SHORT}-Lantern-Row b`)).toBe(`a ${M} b`);
      // each alone is one mask, and two that only touch are two, as ever
      expect(scrubber(values)(`${SHORT} ${ACROSS} ${SHORT}${ACROSS}`)).toBe(`${M} ${M} ${M}${M}`);
    }
  });

  it("masks every place a repeating value runs into itself", () => {
    expect(saved(["abababab"]).scrub(`<${"ab".repeat(7)}a> abababab|abababab`)).toBe(`<${M}a> ${M}|${M}`);
  });

  it("masks the written forms of the longer value whole too", () => {
    const inner = "p&ss w<rd";
    const outer = `my ${inner}"s`;
    const email = mailbox([inner, outer]);
    for (const form of secretForms(outer)) expect(email.scrub(`[${form}]`)).toBe(`[${M}]`);
  });
});

describe("the server's scrubbers composed", () => {
  const pairs = KINDS.flatMap((shorter) => KINDS.filter((longer) => longer !== shorter).map((longer) => [shorter, longer] as const));

  it.each(pairs)("a shorter value the %s holds breaks no longer one the %s holds, in any registration order", (shorter, longer) => {
    for (const order of ORDERS) {
      for (const remove of removals.splice(0)) remove();
      server({ [shorter]: [SHORT], [longer]: [LONG] }, [], order);
      expect(scrubHeldSecrets(`a ${LONG} b ${SHORT} c`)).toBe(`a ${M} b ${M} c`);
      expect(redactSecretsInText(`token: ${LONG}.`)).not.toMatch(/Old-|Falcon|Quay/u);
    }
  });

  it.each(pairs)("values the %s and the %s hold that overlap leave no part, in any registration order", (first, second) => {
    for (const order of ORDERS) {
      for (const remove of removals.splice(0)) remove();
      server({ [first]: [SHORT], [second]: [ACROSS] }, [], order);
      expect(scrubHeldSecrets(`a ${SHORT}-Lantern-Row b`)).toBe(`a ${M} b`);
    }
  });

  it("keeps text that holds neither value, however close it comes", () => {
    server({ mailbox: [SHORT], card: [LONG], vault: [ACROSS] });
    const near = `Old-Amber-River-1 -Falcon-Quay ${SHORT.slice(0, -1)} river-19-lantern-row River-19-Lantern`;
    expect(scrubHeldSecrets(near)).toBe(near);
    // only the value that is whole goes
    expect(scrubHeldSecrets(`Old-${SHORT}-Falcon-Qua`)).toBe(`Old-${M}-Falcon-Qua`);
  });

  it("changes nothing while the three hold nothing", () => {
    server({});
    const text = `a ${LONG} ${ACROSS} 482913 \u0000 \ud800 ${M}`;
    expect(scrubHeldSecrets(text)).toBe(text);
    expect(heldSecretForms()).toEqual([]);
  });

  it("lists the forms they mask longest first, across scrubbers", () => {
    server({ mailbox: [SHORT], card: [LONG], vault: [ACROSS] });
    const lengths = heldSecretForms()!.map((form) => form.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
    expect(lengths.length).toBeGreaterThanOrEqual(3);
  });

  it("is given what each of the server's scrubbers masks, so they are masked together", () => {
    const sources = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts") && !path.includes(".test.") && !path.includes("node_modules"));
    const registrations = sources.flatMap((path) => readFileSync(join(import.meta.dirname, path), "utf8").match(/addHeldSecretScrubber\(\([^;]*;/gu) ?? []);
    expect(registrations).toHaveLength(3);
    for (const registration of registrations) expect(registration).toMatch(/(?:emailService\.heldTexts|\(\) => \w+\.texts\(\))\);$/u);
  });

  it("still runs a scrubber that lists nothing, after those that do", () => {
    server({ vault: [LONG] });
    removals.push(addHeldSecretScrubber((text) => text.replaceAll("bare-value", M)));
    expect(scrubHeldSecrets(`${LONG} bare-value`)).toBe(`${M} ${M}`);
  });
});

describe("one-time codes beside held values", () => {
  it("masks a code that a value overlaps, whole", () => {
    server({ vault: ["13-orchid-gate"] }, ["482913"]);
    expect(scrubHeldSecrets("code 482913-orchid-gate.")).toBe(`code ${M}.`);
  });

  it.each(KINDS)("masks a code against a value the %s holds that ends or starts in a digit, in any registration order", (holder) => {
    for (const order of ORDERS) {
      for (const remove of removals.splice(0)) remove();
      server({ [holder]: ["orchid-77", "55-orchid"] }, ["482913"], order);
      expect(scrubHeldSecrets("orchid-7748291355-orchid")).toBe(`${M}${M}${M}`);
    }
  });

  it("masks one code that runs into another's end", () => {
    server({}, ["k7ab12", "12cd34"]);
    expect(scrubHeldSecrets("[k7ab12cd34]")).toBe(`[${M}]`);
  });

  it("still leaves a code alone where another digit touches it", () => {
    server({ card: [SHORT] }, ["482913"]);
    expect(scrubHeldSecrets("order 14829130, ref 4829135")).toBe("order 14829130, ref 4829135");
  });
});

describe("against a plain search of every place", () => {
  /** What must be masked: every occurrence of every form, found one start at a time, overlapping ones as one. */
  function expected(text: string, forms: readonly string[]): string {
    const spans: Array<[number, number]> = [];
    for (let start = 0; start < text.length; start++) {
      for (const form of forms) if (text.startsWith(form, start)) spans.push([start, start + form.length]);
    }
    let out = "";
    let kept = 0;
    let open: [number, number] | undefined;
    for (const [start, end] of spans) {
      if (open && start < open[1]) { open[1] = Math.max(open[1], end); continue; }
      if (open) { out += text.slice(kept, open[0]) + M; kept = open[1]; }
      open = [start, end];
    }
    return open ? out + text.slice(kept, open[0]) + M + text.slice(open[1]) : text;
  }

  it("agrees over repetitive texts and values", () => {
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const word = (length: number) => Array.from({ length }, () => "aab"[next(3)]).join("");
    for (let round = 0; round < 3_000; round++) {
      for (const remove of removals.splice(0)) remove();
      const values = [word(4 + next(6)), word(4 + next(4)).repeat(1 + next(2)), word(2).repeat(2 + next(3))];
      const held = saved([values[0]!]);
      const vault = card([values[1]!, values[2]!]);
      removals.push(addHeldSecretScrubber((text) => held.scrub(text), () => held.state(), () => held.texts()));
      removals.push(addHeldSecretScrubber((text) => vault.scrub(text), () => vault.heldState(), () => vault.texts()));
      const text = Array.from({ length: 1 + next(6) }, () => (next(2) ? values[next(3)]! : word(next(7)))).join("");
      expect(scrubHeldSecrets(text), JSON.stringify({ values, text })).toBe(expected(text, values));
    }
  });

  it("takes a time linear in a text that repeats a long repeating value", () => {
    server({ vault: ["a".repeat(4_096)], card: ["ab".repeat(2_048)] });
    // searched at every place instead, this text takes several seconds
    const text = `${"a".repeat(4_000_000)}${"ab".repeat(1_000_000)}`;
    const started = performance.now();
    const out = scrubHeldSecrets(text);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(out.length).toBeLessThan(20);
  });
});

describe("another masker beside the held values", () => {
  const hook = `whsec_${"h".repeat(35)}Lantern8`;

  it("leaves no part of a held value a webhook secret lies inside, or runs across", () => {
    server({ vault: [`Quay-${hook}-Falcon`] });
    expect(scrubWebhookText(`a Quay-${hook}-Falcon b`)).toBe("a [webhook secret] b");
    for (const remove of removals.splice(0)) remove();
    server({ card: ["Lantern8-Orchid-Gate"] });
    expect(scrubWebhookText(`a ${hook}-Orchid-Gate b`)).toBe("a [webhook secret] b");
    // each alone, and the two touching, are masked as ever
    expect(scrubWebhookText(`${hook} Lantern8-Orchid-Gate ${hook}Lantern8-Orchid-Gate`)).toBe(`[webhook secret] ${M} [webhook secret]${M}`);
  });

  it("leaves no part of a held value one of the server's own secrets lies inside (devs-report.ts)", () => {
    const own = "plain-environment-value";
    server({ vault: [`Quay-${own}-Falcon`] });
    expect(redactReportText(`a Quay-${own}-Falcon b ${own} c`, [own])).toBe(`a «redacted ${own.length + 12} chars» b «redacted ${own.length} chars» c`);
  });

  it("leaves no part of a held address a report's URL masking would shorten (devs-report.ts)", () => {
    server({ card: ["https://hooks.shop.example/T0K3N-orchid?sig=abc123"] });
    expect(redactReportText("post to https://hooks.shop.example/T0K3N-orchid?sig=abc123 failed", [])).toBe(`post to ${M} failed`);
  });

  const length = (secret: string) => `«redacted ${secret.length} chars»`;
  const PARAMETERS = "?«redacted URL parameters»";
  it.each([
    { cut: "a Bearer token", held: "Acme2024", text: "Authorization: Bearer Acme2024.Zm9vYmFyc2lnbmF0dXJl",
      shown: `Authorization: ${length("Bearer Acme2024.Zm9vYmFyc2lnbmF0dXJl")}` },
    { cut: "an authorization value", held: "Acme2024", text: "authorization: qqAcme2024ZZsecretTAILvalue99",
      shown: `authorization: ${length("qqAcme2024ZZsecretTAILvalue99")}` },
    { cut: "a cookie", held: "Cookie: sid", text: "Cookie: sid=zzzTAILvalue99; theme=dark", shown: M },
    { cut: "an address's query", held: "https://hooks.example.com/services/T0001",
      text: "see https://hooks.example.com/services/T0001/B2/abc?sig=SIGNATUREsecret123 now", shown: `see ${M}/B2/abc${PARAMETERS} now` },
    { cut: "an address's credentials and query", held: "https://svc-user", text: "https://svc-user:Pa55w0rdZZ@db.example.com/x?apikey=zzz111",
      shown: `${M}db.example.com/x${PARAMETERS}` },
    // Shapes the app's own redaction knows (shared/redact.ts), with no header around them.
    { cut: "a bare Bearer token", held: "Acme2024", text: "sent Bearer Acme2024.Zm9vYmFyc2lnbmF0dXJl on", shown: `sent Bearer ${length("Acme2024.Zm9vYmFyc2lnbmF0dXJl")} on` },
    { cut: "a key's shape", held: "Acme2024", text: `key ghp_Acme2024${"secretTAIL".repeat(3)} end`, shown: `key ${length(`ghp_Acme2024${"secretTAIL".repeat(3)}`)} end` },
    { cut: "a named value", held: "Acme2024", text: "password: Acme2024secretTAILvalue99", shown: `password: ${length("Acme2024secretTAILvalue99")}` },
    { cut: "a Bearer token whose word an earlier header takes", held: "ization: Bea",
      text: "authorization=abcdefghij12345 Authorization: Bearer zzzzTAILvalue99", shown: undefined },
    { cut: "a private key's first line", held: "-----BEGIN PRIVATE", text: "-----BEGIN PRIVATE KEY-----\nMIIBsecretTAILvalue99\n-----END PRIVATE KEY-----", shown: undefined },
    { cut: "a JSON web token", held: "eyJhbGciOi", text: "jwt eyJhbGciOiJIUzI1NiJ9.secretTAILvalue99.zzzzTAILvalue99 end", shown: `jwt ${length("eyJhbGciOiJIUzI1NiJ9.secretTAILvalue99.zzzzTAILvalue99")} end` },
    { cut: "a -key assignment", held: "Acme2024", text: "xai-key=Acme2024secretTAILvalue99", shown: `xai-key=${length("Acme2024secretTAILvalue99")}` },
    { cut: "a plural -keys assignment, quoted", held: "Acme2024", text: 'xai-keys="Acme2024secretTAILvalue99"', shown: `xai-keys="${length("Acme2024secretTAILvalue99")}"` },
    { cut: "a secret flag's value", held: "Acme2024", text: "run --token Acme2024secretTAILvalue99", shown: `run --token ${length("Acme2024secretTAILvalue99")}` },
    // The second flag is found only once the key before it is masked, which ends the first flag's value.
    { cut: "a flag found after an earlier mask", held: "Acme2024", text: `--password=abcdefghij=ghp_${"k".repeat(30)}=--token Acme2024secretTAILvalue99`, shown: undefined },
    { cut: "a database address's password", held: "Acme2024", text: "postgres://ada:Acme2024secretTAILvalue99@db", shown: `postgres://ada:${length("Acme2024secretTAILvalue99")}@db` },
    // The header starts in the query and its value follows the address.
    { cut: "a header that starts inside an address", held: "h.example", text: "https://h.example/a?authorization: Bearer zzzzTAILvalue99",
      shown: undefined },
  ])("leaves no part of another secret where a held value would cut $cut short (devs-report.ts)", ({ held, text, shown }) => {
    for (const own of [false, true]) {
      if (!own) server({ vault: [held] });
      // the same value as one of the server's own, held by nothing
      const out = redactReportText(text, own ? [held] : []);
      expect(out, String(own)).not.toMatch(/Zm9v|secretTAIL|zzzTAIL|zzzzTAIL|SIGNATURE|Pa55w0rd|zzz111/u);
      if (shown !== undefined && !own) expect(out).toBe(shown);
      expect(redactReportText(out, own ? [held] : []), "redacting again changes nothing").toBe(out);
      for (const remove of removals.splice(0)) remove();
    }
  });

  // A server or held value in the first header's place makes that header's match take the second header's name.
  it.each(["Token SECOND-secret-998877", "ApiKey SECOND-secret-998877"])("hides a second header's %s after a first header holding a server or held value (devs-report.ts)", (second) => {
    const first = "EnvKeyValue12345";
    for (const separator of ["\n", " "]) {
      const text = `Authorization: ${first}${separator}Proxy-Authorization: ${second}`;
      expect(redactReportText(text, [first])).not.toMatch(/SECOND-secret|EnvKeyValue/u);
      server({ vault: [first] });
      expect(redactReportText(text, [])).not.toMatch(/SECOND-secret|EnvKeyValue/u);
      for (const remove of removals.splice(0)) remove();
    }
  });

  it.each(["abc", "abcdefgh12345"])("hides a second header's secret after a first header's value %s that nothing holds (devs-report.ts)", (first) => {
    for (const next of ["Proxy-Authorization: Token SECOND-secret-998877", "Cookie: sid=SECOND-secret-998877", '"authorization"="ApiKey SECOND-secret-998877"',
      "Authorization: Authorization:\nSECOND-secret-998877"]) {
      const out = redactReportText(`Authorization: ${first} ${next}`, []);
      expect(out, next).not.toMatch(/SECOND-secret/u);
      expect(redactReportText(out, []), "redacting again changes nothing").toBe(out);
    }
  });

  // The second header's value ends the name of a named value, found only once that header is masked.
  it.each(["Kx9", "EnvKeyValue12345"])("hides a named value that shows only once a header after %s is masked (devs-report.ts)", (first) => {
    expect(redactReportText(`Authorization: ${first}\nAuthorization: --password=\nSECOND-secret-998877`, [])).not.toMatch(/SECOND-secret|EnvKeyValue/u);
  });

  it("takes a time linear in the number of authorization names (devs-report.ts)", () => {
    const text = `${"authorization=".repeat(20_000)} Token SECOND-secret-998877`;
    const started = performance.now();
    const out = redactReportText(text, []);
    expect(performance.now() - started).toBeLessThan(500);
    expect(out).not.toContain("SECOND-secret");
  });

  // Names that follow one another with no space between: the last ones' values run on past the first one's.
  it.each([
    "authorization=authorization=Token SECOND-secret-998877",
    "authorization=x.authorization=y.proxy-authorization=ApiKey SECOND-secret-998877",
    "authorization=abcdefgh.authorization = Token SECOND-secret-998877",
    "authorization=abcdefgh.authorization\" : \"SECOND-secret-998877",
    "authorization=authorization=authorization-more SECOND-secret-998877",
    "Authorization: Token authorization=abcdefgh.authorization=Key SECOND-secret-998877",
  ])("hides the last header's secret in %s (devs-report.ts)", (text) => {
    expect(redactReportText(text, [])).not.toContain("SECOND-secret");
  });

  it("masks a report's headers and addresses as ever beside a held value elsewhere in the text (devs-report.ts)", () => {
    const text = "fetch https://ada:hunter22@api.example.com/v1?t=t0p failed, key Quay-Orchid-19\nCookie: a=b; c=d  \nAuthorization: Basic Zm9vOmJhcg==";
    const without = redactReportText(text, []);
    server({ vault: ["Quay-Orchid-19"] });
    expect(redactReportText(text, [])).toBe(without.replace("Quay-Orchid-19", M));
  });

  it.each([
    { cut: "a Bearer token", held: "Acme2024", text: "sent Bearer Acme2024.Zm9vYmFyc2lnbmF0dXJl on" },
    { cut: "a key's shape", held: "Acme2024", text: `key ghp_Acme2024${"secretTAIL".repeat(3)} end` },
    { cut: "a named value", held: "Acme2024", text: "password: Acme2024secretTAILvalue99" },
    { cut: "a named value's name", held: "my pass", text: "my password: secretTAILvalue99" },
    { cut: "a private key's first line", held: "-----BEGIN PRIVATE", text: "-----BEGIN PRIVATE KEY-----\nMIIBsecretTAILvalue99\n-----END PRIVATE KEY-----" },
    { cut: "a secret flag's value", held: "Acme2024", text: "run --token Acme2024secretTAILvalue99" },
    { cut: "a database address's password", held: "Acme2024", text: "postgres://ada:Acme2024secretTAILvalue99@db" },
    // The password holds an @ inside the held value, so only the held mask joins its two ends.
    { cut: "a database address's password around it", held: "p@ss/w", text: "postgres://ada:secretTAILap@ss/wsecretTAILb@db" },
  ])("leaves no part of another secret where a held value cuts $cut short (shared/redact.ts)", ({ held, text }) => {
    server({ vault: [held] });
    const out = redactSecretsInText(text);
    expect(out).not.toMatch(/Zm9v|secretTAIL/u);
    expect(out).not.toContain(held);
    expect(redactSecretsInText(out), "redacting again changes nothing").toBe(out);
  });

  it("masks a held value that is a key, or beside one, as before (shared/redact.ts)", () => {
    const key = `ghp_${"k".repeat(30)}`;
    const other = `ghp_${"o".repeat(30)}`;
    server({ vault: [key, "Quay-Orchid-19"] });
    expect(redactSecretsInText(`${key} then ${other}, password: Quay-Orchid-19 and Quay-Orchid-19`))
      .toBe(`${M} then «redacted ${other.length} chars», password: ${M} and ${M}`);
  });

  it("takes a time linear in the number of places another masker matches", () => {
    const text = "plain-configured-value ".repeat(100_000);
    const places = placesOf(text, ["plain-configured-value"]);
    const started = performance.now();
    const out = scrubHeldSecretsBeside(text, places, () => "[redacted]");
    // looking through every place for every mask, this takes many seconds
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(out).toBe("[redacted] ".repeat(100_000));
    const own = performance.now();
    redactReportText(text, ["plain-configured-value"]);
    expect(performance.now() - own).toBeLessThan(2_000);
  });

  it("leaves out a CSV row whose labelling hides the shorter of two overlapping values with quotes (knowledge-base/answer.ts)", () => {
    // The longer one replaced first breaks the shorter, which labelling hides by collapsing its double space; the
    // passage read as laid out before masking finds it (fix/held-layout-inner).
    server({ mailbox: ['Mar"low-Anchor-Pier7', 'Pier7"  Lamp9'] });
    const ready = searchablePassages([{ id: "e".repeat(64), name: "staff.csv", passages: ['id,code\n1,"Mar""low-Anchor-Pier7""  Lamp9"', "id,code\n2,plain"] }], LOCAL_MASKING);
    expect(ready.map(({ passage }) => passage)).toEqual([2]);
  });
});

describe("what reads the scrubbers", () => {
  it("leaves out a CSV row whose labelling hides the longer of two values a shorter one starts (knowledge-base/answer.ts)", () => {
    // Labelling collapses the double space, so the longer value shows to no scrubber in the labelled row.
    server({ mailbox: ['Kes"trel', 'Kes"trel  Harbour9'] });
    const ready = searchablePassages([{ id: "d".repeat(64), name: "staff.csv", passages: ['id,code\n1,"Kes""trel  Harbour9"', "id,code\n2,plain"] }], LOCAL_MASKING);
    expect(ready.map(({ passage }) => passage)).toEqual([2]);
  });

  it("finds a value an embedding model's instruction runs into beside one inside the instruction (knowledge-base/embeddings.ts)", () => {
    // "ent: " lies inside the instruction and inside the value that runs on from it into the text.
    server({ mailbox: ["ent: "], card: ["ment: Qx7Plo"] });
    expect(heldInRankInputs("nomic-embed-text", [], ["Qx7Plo is the wifi"])).toBe(true);
    expect(heldInRankInputs("nomic-embed-text", [], ["We open at 9."])).toBe(false);
  });

  it("finds what is left of a value the instruction runs into once another value in the text is masked (CONTINUE C4)", () => {
    // "ment: Kes" runs from the instruction into the text; "strel" lies in the text and is masked before it is sent.
    server({ mailbox: ["strel"], card: ["ment: Kes"] });
    const sent = scrubHeldSecrets("Kestrel is the wifi");
    expect(sent).toBe(`Ke${M} is the wifi`);
    expect(heldInRankInputs("nomic-embed-text", [], [sent])).toBe(true);
    // Masked from its first character, what is left may still be that value's end.
    expect(heldInRankInputs("nomic-embed-text", [], [`${M} is the wifi`])).toBe(true);
    // A masked text no value runs into from the instruction is sent as before.
    expect(heldInRankInputs("nomic-embed-text", [], [`The code is ${M}.`])).toBe(false);
  });

  it("takes a masked text as holding one while saying what a scrubber holds throws (CONTINUE C4)", () => {
    server({ mailbox: ["strel"] });
    const sent = scrubHeldSecrets("Kestrel is the wifi");
    // One that holds "ment: Kes" and masks it, but throws when asked what it holds.
    removals.push(addHeldSecretScrubber((text) => text.replaceAll("ment: Kes", M), () => { throw new Error("locked"); }));
    expect(heldSecretForms()).toBeNull();
    expect(heldInRankInputs("nomic-embed-text", [], [sent])).toBe(true);
    // A text nothing was masked in is sent as before.
    expect(heldInRankInputs("nomic-embed-text", [], ["We open at 9."])).toBe(false);
  });

  it("sends the platform's embedder no part of a value its instruction runs into beside one in the text (CONTINUE C4)", async () => {
    server({ mailbox: ["strel"], card: ["ery: Kes"] });
    const bodies: string[] = [];
    const embed = ollamaEmbedder(() => ({ ollamaUrl: "http://127.0.0.1:11434", embeddingModel: "qwen3-embedding:0.6b" }),
      async (_url, init) => { bodies.push(String(init?.body)); return Response.json({ embeddings: [[1, 0]] }); });
    await embed(["Kestrel ward"], "query");
    expect((JSON.parse(bodies[0]!) as { input: string[] }).input).toEqual([`${GLOSSARY_QUERY_INSTRUCTION}${M}`]);
    // A passage has no instruction: masked as before.
    await embed(["Kestrel ward"], "passage");
    expect((JSON.parse(bodies[1]!) as { input: string[] }).input).toEqual([`Ke${M} ward`]);
  });
});

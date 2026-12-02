import { expect, it } from "vitest";

import { hostTimeout } from "../server/testing/host-timeout.ts";
import { holdsCredential, mask, redactSecretsInText, scrubHeldSecrets } from "./redact.ts";

const ORACLE_PREFIXES: RegExp[] = [
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bxai-[A-Za-z0-9_-]{20,}/g,
  /\bgsk_[A-Za-z0-9]{40,}/g,
  /\bcsk-[A-Za-z0-9]{32,}/g,
  /\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bpypi-AgE[A-Za-z0-9_-]{82,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g,
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])/g,
  /\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/g,
  /\bwhsec_[A-Za-z0-9_-]{20,}/g,
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  /\bbak_[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];
const ORACLE_PREFIX_TESTS = ORACLE_PREFIXES.map((re) => new RegExp(re.source));
const ORACLE_BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
const ORACLE_BASIC_AUTH = /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+/]{4,}={0,2})(?![A-Za-z0-9._~+/=-])/gi;
const ORACLE_PEM_BLOCK = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY-----)/g;
const ORACLE_KEY_VALUE =
  /\b((?:[A-Za-z0-9_-]*_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3/gi;
const ORACLE_KEY_SUFFIX_ASSIGNMENT = /\b([A-Za-z][A-Za-z0-9_-]*[_-]key)s?(=)(["']?)([A-Za-z0-9._~+/=-]+)\3/gi;
const ORACLE_SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\2/gi;
const ORACLE_URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:)([^\s/@'"«»]+)(@)/gi;

function oracleRedact(text: string): string {
  if (!text) return text;
  const held = scrubHeldSecrets(text);
  if (held.length < 8) return held;
  let out = held;
  out = out.replace(ORACLE_PEM_BLOCK, (_m, open: string, body: string, close: string) => `${open}\n${mask(body.trim())}\n${close}`);
  for (const re of ORACLE_PREFIXES) out = out.replace(re, (m) => mask(m));
  out = out.replace(ORACLE_BEARER, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`);
  out = out.replace(ORACLE_BASIC_AUTH, (_m, lead: string, creds: string) => `${lead}${mask(creds)}`);
  out = out.replace(ORACLE_KEY_VALUE, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(ORACLE_KEY_SUFFIX_ASSIGNMENT, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${mask(value)}${quote}`);
  out = out.replace(ORACLE_SECRET_FLAG, (_m, flag: string, quote: string, value: string) => `${flag}${quote}${mask(value)}${quote}`);
  out = out.replace(ORACLE_URL_USERINFO, (_m, lead: string, secret: string, at: string) => `${lead}${mask(secret)}${at}`);
  return out;
}

const oracleHoldsCredential = (text: string) => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text) || ORACLE_PREFIX_TESTS.some((re) => re.test(text));

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BOUNDARIES = ["/", "0", "9", ":", "@", "A", "Z", "[", "`", "a", "z", "{", "_", "-", ".", "~", "+", "=", "'", "\"", "«", "»", "|", "#", "%",
  " ", "\t", "\n", "\r", "\u00a0", "\u2028", "\u3000", "\ufeff", "\u017f", "\u212a", "\u0130", "é", "ع", "٣", "\u{1d400}", "\u{1f600}", "\ud800", "\udc00"];
const PIECES = ["eyJ", "eyJhbGciOiJIUzI1NiJ9", "abcdefgh", "ABCDEFGH", "12345678", "token", "Tokens", "secret", "SECRETS", "api_key", "api-key", "APIKEY",
  "auth_token", "auth-token", "access_key", "private-key", "password", "passwd", "authorization", "Authorizations", "my_", "x-", "_key", "-Key", "_KEYS",
  "hotkey", "keyboard", "key", "=", "= ", " : ", ":", "=\"", "='", "\" ", "--token", "--password=", "--api-key ", "--secret \"", "Bearer ", "bearer\t",
  "Authorization: Basic ", "Authorization=\"Basic ", "Basic ", "://", "http://", "https://", "ftp+x.y-z://", "user:", "pa:ss@", "@host", "mailto:",
  "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN ", " PRIVATE KEY", "PRIVATE KEY-----", "-----END PRIVATE KEY-----",
  "-----END EC PRIVATE KEY-----", "-----END ", "sk-ant-", "sk-", "sk_live_", "ghp_", "github_pat_", "glpat-", "xoxb-", "xapp-1-", "AKIA", "AIza",
  "npm_", "ntn_", "pplx-", "whsec_", "SG.", "bak_", "LLM|123456|", "omd_", "hf_", "gsk_", "csk-", "pypi-AgE", "xai-", "«redacted 8 chars»"];
const RUNS = ["a", "A", "1", "-", "_", ".", "a-", "a_", "a.", "eyJ-", "eyJa", "token-", "token_", "a-key", "_key", "x://", "a:", "=", " ", "'", "+", "/",
  "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"];

const KEYWORDS = ["api_key", "API-KEY", "apikey", "secret", "token", "password", "passwd", "authorization", "Authorization", "auth_token", "auth-token",
  "authtoken", "access_key", "access-key", "accesskey", "private_key", "PRIVATE-KEY", "privatekey", "toke", "secre", "key", "Key", "KEY"];
const SEPARATORS = ["=", ":", " = ", ": ", "\t:\t", "\"=", "'=", "\" : ", "=\n", " ", "", "-", "_"];
const QUOTES = ["", "", "\"", "'"];

function generator(seed: number): () => string {
  const random = seeded(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const word = (alphabet: readonly string[], most: number) => {
    let text = "";
    for (let length = Math.floor(random() * (most + 1)); length > 0; length--) text += pick(alphabet);
    return text;
  };
  const NAME = ["a", "b", "Z", "1", "_", "-", "-", "_"];
  const VALUE = ["a", "Z", "9", ".", "~", "+", "/", "=", "-", "_"];
  const SCHEME = ["a", "z", "Q", "1", "+", ".", "-"];
  const USER = ["u", "1", "%", "!", ".", ":", "@", "-", "_", "«"];
  const shapes: (() => string)[] = [
    () => `${word(NAME, 20)}${pick(KEYWORDS)}${random() < 0.3 ? pick(["s", "S"]) : ""}${pick(SEPARATORS)}${pick(QUOTES)}${word(VALUE, 14)}${pick(QUOTES)}`,
    () => `${word(NAME, 12)}${pick(["_", "-"])}${pick(["key", "KEY", "Key", "keys", "KEYS"])}=${pick(QUOTES)}${word(VALUE, 6)}${pick(QUOTES)}`,
    () => `${word(SCHEME, 16)}://${word(USER, 8)}${random() < 0.7 ? ":" : ""}${word(USER, 8)}${random() < 0.7 ? "@" : ""}`,
    () => `${word(NAME, 4)}eyJ${word(NAME, 12)}${pick([".", ".", "-", ""])}${word(NAME, 12)}${pick([".", ".", ""])}${word(NAME, 12)}${pick(["-", " ", ".", ""])}`,
    () => `${pick(["-----BEGIN ", "-----BEGIN RSA ", "-----END "])}${word(["A", " ", "P"], 3)}${pick(["PRIVATE KEY-----", "PRIVATE KEY----", "KEY-----"])}${word(VALUE, 6)}`,
    () => `${pick(["--token", "--password", "--api-key", "--SECRET"])}${pick(["=", " ", "  ", "\t"])}${pick(QUOTES)}${word([...VALUE, "-"], 8)}${pick(QUOTES)}`,
    () => `${pick(["Authorization", "authorization", "Bearer", "bearer"])}${pick(["", "\"", "'"])}${pick([": ", "=", " ", ":"])}${pick(["", "\"", "'"])}${pick(["Basic ", "basic\t", ""])}${word([...VALUE, "="], 16)}`,
  ];
  return () => {
    let text = "";
    for (let parts = Math.floor(random() * 14); parts > 0; parts--) {
      const roll = random();
      if (roll < 0.06) text += pick(RUNS).repeat(1 + Math.floor(random() * 48));
      else if (roll < 0.35) text += pick(BOUNDARIES);
      else if (roll < 0.65) text += pick(PIECES);
      else text += pick(shapes)();
    }
    return text;
  };
}

it("redacts byte for byte as the regular expressions did, over a million generated texts", { timeout: hostTimeout(180_000) }, () => {
  const next = generator(0x5eed);
  const differences: { text: string; expected: unknown; actual: unknown }[] = [];
  let redacted = 0;
  let holding = 0;
  for (let index = 0; index < 1_000_000; index++) {
    const text = next();
    const expected = oracleRedact(text);
    const actual = redactSecretsInText(text);
    if (expected !== text) redacted++;
    if (actual !== expected && differences.length < 5) differences.push({ text, expected, actual });
    const holds = oracleHoldsCredential(text);
    if (holds) holding++;
    if (holdsCredential(text) !== holds && differences.length < 5) differences.push({ text, expected: holds, actual: !holds });
  }
  expect(differences).toEqual([]);
  expect(redacted).toBeGreaterThan(100_000);
  expect(holding).toBeGreaterThan(100_000);
});

const KiB = 1024;
const filled = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

it("takes time linear in the text on runs crafted to make the regular expressions backtrack", () => {
  const crafted = [
    filled("eyJ-", 512 * KiB),
    `${filled("eyJ-", 512 * KiB)}.${filled("a", 64 * KiB)}`,
    `${filled("a-", 512 * KiB)}token: x`,
    `${filled("token-", 512 * KiB)} token=x`,
    `${filled("a_", 512 * KiB)}secret="${filled("b", 64 * KiB)}'`,
    `${filled("a-key", 512 * KiB)} a-key=x`,
    `${filled("a-", 512 * KiB)}key="x`,
    `${filled("a.", 512 * KiB)} ://b:c@`,
    `a://${filled("b.", 512 * KiB)}:${filled("c", 64 * KiB)} x://u:p@`,
    filled("-----BEGIN PRIVATE KEY-----", 512 * KiB),
  ];
  for (const text of crafted) {
    const started = performance.now();
    redactSecretsInText(text);
    holdsCredential(text);
    expect(performance.now() - started, text.slice(0, 40)).toBeLessThan(hostTimeout(1000));
  }
});

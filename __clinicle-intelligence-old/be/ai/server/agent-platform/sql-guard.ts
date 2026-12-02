// Security invariant: a statement reaches SQL Server only if every token is accounted for here: one SELECT (optionally
// behind CTEs), no comments, no variables but server-bound parameters, only approved objects and approved columns, only
// listed functions, and no T-SQL reserved word outside the SELECT grammar (T-SQL runs a second statement without a `;`).
// Anything this file does not recognise is refused, never passed through.
import { scrubHeldSecrets } from "../../shared/redact.ts";
import { shadowed, shadowRoom, shadowSkipped } from "../shadow-hook.ts";

export interface ApprovedSqlObject {
  /** Schema-qualified, as `schema.object`. */
  name: string;
  columns: readonly string[];
  /** Injected as `[column] = @parameter` around every reference to the object; with `parameters` (a filter by department or
   * clinic role, SPEC-P34 P4 §3.2 R3), as `[column] IN (@p0, @p1, …)`, a fixed count whose unused ones are bound NULL. */
  rowFilter?: { column: string; parameter: string } | { column: string; parameters: readonly string[] };
}

export interface SqlGuardPolicy {
  objects: readonly ApprovedSqlObject[];
  maxRows: number;
  /** Server-bound parameter names (without `@`) the statement may use. */
  parameters?: readonly string[];
}

export type SqlGuardResult =
  | { ok: true; sql: string; objects: string[]; columns: string[]; parameters: string[] }
  | { ok: false; reason: string };

type TokenKind = "word" | "quoted" | "string" | "number" | "param" | "punct";
interface Token { kind: TokenKind; text: string; value: string }

// Transact-SQL reserved keywords (SQL Server 2022 documentation, "Reserved keywords").
const RESERVED = new Set(`add all alter and any as asc authorization backup begin between break browse bulk by cascade case
check checkpoint close clustered coalesce collate column commit compute constraint contains containstable continue convert
create cross current current_date current_time current_timestamp current_user cursor database dbcc deallocate declare
default delete deny desc disk distinct distributed double drop dump else end errlvl escape except exec execute exists exit
external fetch file fillfactor for foreign freetext freetexttable from full function goto grant group having holdlock
identity identity_insert identitycol if in index inner insert intersect into is join key kill left like lineno load merge
national nocheck nonclustered not null nullif of off offsets on open opendatasource openquery openrowset openxml option or
order outer over percent pivot plan precision primary print proc procedure public raiserror read readtext reconfigure
references replication restore restrict return revert revoke right rollback rowcount rowguidcol rule save schema
securityaudit select semantickeyphrasetable semanticsimilaritydetailstable semanticsimilaritytable session_user set setuser
shutdown some statistics system_user table tablesample textsize then to top tran transaction trigger truncate try_convert
tsequal union unique unpivot update updatetext use user values varying view waitfor when where while with within
writetext`.split(/\s+/u));

const ALLOWED_RESERVED = new Set(`all and any as asc between by case coalesce convert cross current current_timestamp desc
distinct else end escape except exists from full group having in inner intersect is join left like not null nullif on or
order outer over right select some then top try_convert union when where with`.split(/\s+/u));

const EXTRA_FORBIDDEN = new Set(["offset", "next", "apply", "throw", "go", "send", "receive", "enable", "disable", "move",
  "nolock", "readpast", "tablock", "xlock", "updlock", "rowlock", "paglock", "readuncommitted", "serializable"]);

// Not reserved in T-SQL: keywords only inside OVER (...), and anywhere else the name of a column.
const WINDOW_WORDS = new Set(["rows", "range", "row", "unbounded", "preceding", "following", "partition"]);
const KEYWORDS = new Set([...ALLOWED_RESERVED, ...WINDOW_WORDS]);

const FUNCTIONS = new Set([
  "count", "count_big", "sum", "avg", "min", "max", "stdev", "stdevp", "var", "varp", "string_agg",
  "cast", "try_cast", "convert", "try_convert", "coalesce", "isnull", "nullif", "iif", "choose",
  "abs", "ceiling", "floor", "round", "power", "sqrt", "sign", "exp", "log", "log10",
  "len", "datalength", "lower", "upper", "ltrim", "rtrim", "trim", "left", "right", "substring", "replace", "concat",
  "concat_ws", "charindex", "patindex", "reverse", "replicate", "format", "str", "stuff", "space",
  "getdate", "getutcdate", "sysdatetime", "sysutcdatetime", "dateadd", "datediff", "datediff_big",
  "datepart", "datename", "datetrunc", "datefromparts", "eomonth", "year", "month", "day", "isdate", "isnumeric",
  "row_number", "rank", "dense_rank", "ntile", "lag", "lead", "first_value", "last_value", "percent_rank", "cume_dist",
]);

const DATEPART_FUNCTIONS = new Set(["dateadd", "datediff", "datediff_big", "datepart", "datename", "datetrunc"]);
const DATEPARTS = new Set([
  "year", "yy", "yyyy", "quarter", "qq", "q", "month", "mm", "m", "dayofyear", "dy", "y", "day", "dd", "d", "week", "wk",
  "ww", "weekday", "dw", "hour", "hh", "minute", "mi", "n", "second", "ss", "s", "millisecond", "ms", "iso_week", "isowk",
]);
const TYPES = new Set([
  "int", "bigint", "smallint", "tinyint", "bit", "decimal", "numeric", "money", "smallmoney", "float", "real",
  "date", "datetime", "datetime2", "smalldatetime", "datetimeoffset", "time", "char", "varchar", "nchar", "nvarchar",
  "uniqueidentifier",
]);

const PUNCT = /^(?:<>|!=|>=|<=|!<|!>|::|[(),.;*+\-/%=<>~&|^!])/u;

function tokenize(text: string, tokens: Token[] = []): Token[] | string {
  let at = 0;
  while (at < text.length) {
    const rest = text.slice(at);
    const space = /^\s+/u.exec(rest);
    if (space) { at += space[0].length; continue; }
    if (rest.startsWith("--") || rest.startsWith("/*")) return "Comments are not allowed. Remove them and send only the SELECT statement.";
    if (/^0x/iu.test(rest)) return "Binary literals are not allowed.";
    const string = /^N?'(?:[^']|'')*'/u.exec(rest);
    if (string) { tokens.push({ kind: "string", text: string[0], value: string[0] }); at += string[0].length; continue; }
    if (/^N?'/u.test(rest)) return "A string literal is not closed.";
    const bracket = /^\[((?:[^\]]|\]\])+)\]/u.exec(rest);
    if (bracket) { tokens.push({ kind: "quoted", text: bracket[0], value: bracket[1]!.replace(/\]\]/gu, "]") }); at += bracket[0].length; continue; }
    const quoted = /^"((?:[^"]|"")+)"/u.exec(rest);
    if (quoted) { tokens.push({ kind: "quoted", text: quoted[0], value: quoted[1]!.replace(/""/gu, "\"") }); at += quoted[0].length; continue; }
    if (rest.startsWith("[") || rest.startsWith("\"")) return "A quoted identifier is not closed.";
    if (rest.startsWith("@@")) return "System variables are not allowed.";
    const param = /^@([A-Za-z_][A-Za-z0-9_]*)/u.exec(rest);
    if (param) { tokens.push({ kind: "param", text: param[0], value: param[1]! }); at += param[0].length; continue; }
    if (rest.startsWith("@")) return "Variables are not allowed.";
    const number = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/u.exec(rest);
    if (number) { tokens.push({ kind: "number", text: number[0], value: number[0] }); at += number[0].length; continue; }
    if (rest.startsWith("#")) return "Temporary tables are not allowed.";
    const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(rest);
    if (word) { tokens.push({ kind: "word", text: word[0], value: word[0] }); at += word[0].length; continue; }
    const punct = PUNCT.exec(rest);
    if (punct) { tokens.push({ kind: "punct", text: punct[0], value: punct[0] }); at += punct[0].length; continue; }
    return `Unexpected character ${JSON.stringify(rest[0])}.`;
  }
  return tokens;
}

const lower = (value: string) => value.toLowerCase();
const isWord = (token: Token | undefined, value?: string) =>
  token?.kind === "word" && (value === undefined || lower(token.value) === value);
const isPunct = (token: Token | undefined, value: string) => token?.kind === "punct" && token.value === value;
const isName = (token: Token | undefined) =>
  token !== undefined && (token.kind === "quoted" || (token.kind === "word" && !KEYWORDS.has(lower(token.value))));

/** The normalized `schema.object` key; a bare name means `dbo`. */
export function sqlObjectKey(name: string): string {
  const parts = name.split(".").map((part) => part.trim().replace(/^\[(.*)\]$/u, "$1"));
  return (parts.length === 1 ? ["dbo", parts[0]!] : parts).map(lower).join(".");
}

/** Tokens back to text: no space inside parentheses or before a comma or dot, so the statement reads as written. */
function spaced(parts: readonly string[]): string {
  let out = "";
  for (const [index, part] of parts.entries()) {
    const previous = parts[index - 1];
    const tight = index === 0 || part === ")" || part === "," || part === "." || previous === "(" || previous === ".";
    out += (tight ? "" : " ") + part;
  }
  return out;
}

const quote = (name: string) => `[${name.replace(/\]/gu, "]]")}]`;

interface Reference { start: number; end: number; after: number; key: string; alias: string | null }
interface Call { fn: string; depth: number; arg: number }

/** One SELECT: the aliases its FROM defines and the names its select list gives. SQL Server resolves `alias.column` from
 * the innermost SELECT outward, so each SELECT keeps its own aliases. */
interface Scope {
  parent: Scope | null;
  /** Scopes skipped on the way to `parent`: a subquery in FROM cannot see the other views of that FROM. */
  hidden: readonly Scope[];
  /** Where the ON clause this scope sits in begins in `parent`: the views `parent` joins after it are not visible. */
  parentCutoff: number;
  aliases: Map<string, { target: string | null; at: number }>;
  selectAliases: Set<string>;
  /** The first SELECT of a UNION, EXCEPT or INTERSECT chain: its select list names the columns an ORDER BY sorts. */
  head: Scope | null;
}
/** What a parenthesis holds, for the SELECT that may open inside it: an expression (a subquery sees the SELECT around it),
 * a subquery in FROM, a CTE body (sees no SELECT) or a parenthesized part of a UNION. */
type ParenKind = "expression" | "derived" | "cte" | "member";
interface Paren extends Call { derived: boolean; kind: ParenKind; base: Scope; baseCutoff: number }
interface Level { scope: Scope; cutoff: number; pendingOn: boolean; cases: number }
interface Cte { name: string; open: number; close: number; recursiveFrom: number }

const QUALIFY = "Qualify each column with its view alias, for example d.DeliveredCount, when a query reads more than one view or subquery.";
const ONE_STATEMENT = "Send exactly one statement: a subquery must be in parentheses.";
const COLUMN_LIST = "Name columns in the select list with AS: a column list or table hints after a view or subquery are not allowed.";

// What may come right before a parenthesized subquery. After anything else (a name, a value, a closing parenthesis,
// END) T-SQL ends the statement and runs `(SELECT ...)` as a second one.
const BEFORE_SUBQUERY = new Set(["in", "exists", "from", "join", "all", "any", "some", "not", "and", "or", "case", "when",
  "then", "else", "select", "distinct", "by", "on", "where", "having", "between", "like", "escape", "union", "except",
  "intersect"]);
const OPERATORS = new Set(["=", "<>", "!=", "<", ">", "<=", ">=", "!<", "!>", "+", "-", "*", "/", "%", "&", "|", "^", "~", ","]);

const newScope = (parent: Scope | null, hidden: readonly Scope[], parentCutoff: number): Scope =>
  ({ parent, hidden, parentCutoff, aliases: new Map(), selectAliases: new Set(), head: null });

const MAX_STATEMENT_UNITS = 20_000;

/** A guard's call as the shadow is shown it: the statement, and what the guard reads of the policy. */
interface ShownInput { text: string; policy: SqlGuardPolicy }

function shownInput(text: string, policy: SqlGuardPolicy): ShownInput {
  return {
    text,
    policy: {
      objects: policy.objects.map(({ name, columns, rowFilter }) =>
        ({ name, columns: [...columns], ...(rowFilter && "parameter" in rowFilter ? { rowFilter: { column: rowFilter.column, parameter: rowFilter.parameter } } : {}) })),
      maxRows: policy.maxRows,
      ...(policy.parameters ? { parameters: [...policy.parameters] } : {}),
    },
  };
}

/**
 * Security invariant: a held secret's value never reaches the shadow, however T-SQL escapes it: `''` in a string
 * literal, `]]` in a [name], `""` in a "name". Each escape is undone on its own (one quoting's escape is another's plain
 * text), and each form is read as written and in lower and upper case, as the guard and its port fold names and words;
 * a held value is matched case for case.
 */
function heldInStatement(text: string): boolean {
  const unescaped = [text, text.replaceAll("''", "'"), text.replaceAll("]]", "]"), text.replaceAll("\"\"", "\"")];
  const forms = new Set(unescaped.flatMap((form) => [form, form.toLowerCase(), form.toUpperCase()]));
  for (const form of forms) if (scrubHeldSecrets(form) !== form) return true;
  return false;
}

/**
 * Security invariant, with heldInStatement: the names the port derives beyond the statement's text and the policy as
 * written. From each token the guard read: its value (a [name] or "name" unescaped) and its own lower case (a Σ that
 * ends the token is ς there, whatever follows it in the text), and the name a FROM would read from it, alone or joined
 * to the next by a dot, with its schema.object key. From the policy: each view's name and key, and each column, bound
 * parameter and row-filter parameter in lower case.
 */
function derivedNames(tokens: readonly Token[], policy: SqlGuardPolicy): string[] {
  const names: string[] = [];
  for (const [at, token] of tokens.entries()) {
    if (token.kind !== "word" && token.kind !== "quoted" && token.kind !== "param") continue;
    names.push(token.value, lower(token.value));
    if (token.kind === "param" || isPunct(tokens[at - 1], ".")) continue;
    const next = isPunct(tokens[at + 1], ".") ? tokens[at + 2] : undefined;
    const raw = next?.kind === "word" || next?.kind === "quoted" ? `${token.value}.${next.value}` : token.value;
    names.push(raw, sqlObjectKey(raw));
    if (raw === token.value) names.push(`cte:${lower(raw)}`);
  }
  for (const { name, columns, rowFilter } of policy.objects) {
    names.push(name, sqlObjectKey(name), ...columns.map(lower));
    if (rowFilter) names.push(...("parameter" in rowFilter ? [rowFilter.parameter] : rowFilter.parameters).map(lower));
  }
  names.push(...(policy.parameters ?? []).map(lower));
  return names;
}

/** One scrub over every name, each apart from the next, so no held value is read across two. */
function heldInNames(names: readonly string[]): boolean {
  const joined = names.join("\0");
  return scrubHeldSecrets(joined) !== joined;
}

/** The tokens the guard reads of `text`, up to one it cannot read. */
function readTokens(text: string): Token[] {
  const tokens: Token[] = [];
  if (text.length <= MAX_STATEMENT_UNITS) tokenize(text, tokens);
  return tokens;
}

/** Whether the port could be given a held secret by a guard's call as it is sent: in its statement however T-SQL escapes
 * it (heldInStatement), or among the names the port derives from the statement and the policy (derivedNames). */
function heldInShown(sent: unknown): boolean {
  const { text, policy } = sent as ShownInput;
  return heldInStatement(text) || heldInNames(derivedNames(readTokens(text), policy));
}

/** The guard's answer, returned unchanged. A shadow that compares `sql` is asked for room first: with none, the call costs
 * only the guard and the asking, and the shadow counts it dropped. With room, the shadow is shown the statement and the
 * policy with the answer, unless they cannot be shown as data, or the port could build a held secret from them as they
 * are sent (heldInShown, which the shadow asks last): either is counted skipped. The statement may hold a patient's
 * details: python-app/shadow.ts never logs it. */
export function guardSqlQuery(text: string, policy: SqlGuardPolicy): SqlGuardResult {
  const result = guard(text, policy);
  if (!shadowRoom("sql")) return result;
  // The port knows only the `=` form (SPEC-P34 P4 §3.2 F4): a call with an IN form is counted, never shown.
  if (policy.objects?.some(({ rowFilter }) => rowFilter && !("parameter" in rowFilter))) {
    shadowSkipped("sql");
    return result;
  }
  let input: ShownInput;
  try {
    input = shownInput(text, policy);
  } catch {
    shadowSkipped("sql"); // counted: what it holds cannot be read as data
    return result;
  }
  return shadowed("sql", input, result, heldInShown);
}

function guard(text: string, policy: SqlGuardPolicy): SqlGuardResult {
  const fail = (reason: string): SqlGuardResult => ({ ok: false, reason });
  if (!text.trim()) return fail("Send one SELECT statement.");
  if (text.length > MAX_STATEMENT_UNITS) return fail("The statement is too long.");
  if (!Number.isInteger(policy.maxRows) || policy.maxRows < 1) return fail("This agent has no row limit configured.");
  const lexed = tokenize(text);
  if (typeof lexed === "string") return fail(lexed);
  const tokens = isPunct(lexed.at(-1), ";") ? lexed.slice(0, -1) : lexed;
  if (!tokens.length) return fail("Send one SELECT statement.");

  const approved = new Map(policy.objects.map((object) => [sqlObjectKey(object.name), object]));
  const allowedParameters = new Set((policy.parameters ?? []).map(lower));

  for (const [at, token] of tokens.entries()) {
    if (isPunct(token, ";")) return fail("Send exactly one statement.");
    if (isPunct(token, "::")) return fail("Scope qualifiers are not allowed.");
    if (token.kind === "param" && !allowedParameters.has(lower(token.value))) return fail(`@${token.value} is not a parameter of this query.`);
    if ((token.kind === "word" || token.kind === "quoted") && /^(?:sp|xp|fn)_/iu.test(token.value)) return fail("System procedures and functions are not allowed.");
    if (token.kind !== "word") continue;
    const word = lower(token.value);
    if ((RESERVED.has(word) && !ALLOWED_RESERVED.has(word)) || EXTRA_FORBIDDEN.has(word)) {
      return fail(`${token.value.toUpperCase()} is not allowed: only a read-only SELECT over approved views can run. Put a column with this name in [brackets].`);
    }
    if (word === "with" && at !== 0) return fail("WITH is allowed only at the start, for common table expressions; table hints are not allowed.");
  }

  const nameTokens = new Set<number>();
  const ctes: Cte[] = [];
  const cteColumns = new Set<string>();
  const cteAs = new Set<number>();
  const objectNames = new Map([...approved].map(([key, object]) => [key.split(".").at(-1)!, object.name]));
  let index = 0;
  if (isWord(tokens[0], "with")) {
    index = 1;
    for (;;) {
      if (!isName(tokens[index])) return fail("Name each common table expression: WITH name AS (SELECT ...).");
      const shown = tokens[index]!.value;
      const name = lower(shown);
      if (ctes.some((cte) => cte.name === name)) return fail(`Give each common table expression its own name: ${shown} is used twice.`);
      // A CTE named like an approved view makes one name read the CTE in some FROMs and the view in others.
      const view = objectNames.get(name);
      if (view) return fail(`${shown} is the name of the approved view ${view}: give the common table expression another name.`);
      nameTokens.add(index++);
      if (isPunct(tokens[index], "(")) {
        index++;
        while (index < tokens.length && !isPunct(tokens[index], ")")) {
          if (isName(tokens[index])) { cteColumns.add(lower(tokens[index]!.value)); nameTokens.add(index); }
          else if (!isPunct(tokens[index], ",")) return fail("List CTE columns as plain names.");
          index++;
        }
        index++;
      }
      if (!isWord(tokens[index], "as") || !isPunct(tokens[index + 1], "(")) return fail("Write each CTE as name AS (SELECT ...).");
      cteAs.add(index);
      index++;
      const open = index;
      let recursiveFrom = -1;
      let depth = 0;
      do {
        if (isPunct(tokens[index], "(")) depth++;
        else if (isPunct(tokens[index], ")")) depth--;
        else if (depth === 1 && recursiveFrom < 0 && isWord(tokens[index], "union") && isWord(tokens[index + 1], "all")) recursiveFrom = index;
        index++;
      } while (index < tokens.length && depth > 0);
      if (depth !== 0) return fail("Parentheses are not balanced.");
      ctes.push({ name, open, close: index - 1, recursiveFrom });
      if (isPunct(tokens[index], ",")) { index++; continue; }
      break;
    }
    if (!isWord(tokens[index], "select")) return fail("A WITH clause must be followed by one SELECT.");
  } else if (!isWord(tokens[0], "select")) {
    return fail("Only a SELECT statement can run.");
  }
  const mainSelect = index;
  const afterSetOperator = (at: number) => isWord(tokens[at - 1], "union") || isWord(tokens[at - 1], "except") ||
    isWord(tokens[at - 1], "intersect") || (isWord(tokens[at - 1], "all") && isWord(tokens[at - 2], "union"));
  // `TOP n` or `TOP (n)` ending at `at`, so a subquery may follow it as the first select item.
  const endsTop = (at: number) => (tokens[at]?.kind === "number" && isWord(tokens[at - 1], "top")) ||
    (isPunct(tokens[at], ")") && tokens[at - 1]?.kind === "number" && isPunct(tokens[at - 2], "(") && isWord(tokens[at - 3], "top"));
  for (const [at, token] of tokens.entries()) {
    if (!isWord(token, "select") || at === mainSelect || afterSetOperator(at)) continue;
    if (!isPunct(tokens[at - 1], "(")) return fail(ONE_STATEMENT);
    let first = at - 1;
    while (isPunct(tokens[first - 1], "(")) first--;
    const lead = tokens[first - 1];
    const fits = endsTop(first - 1) || (lead?.kind === "punct" && OPERATORS.has(lead.value)) ||
      (lead?.kind === "word" && (BEFORE_SUBQUERY.has(lower(lead.value)) || FUNCTIONS.has(lower(lead.value)) || cteAs.has(first - 1)));
    if (!fits) {
      return fail("Send exactly one statement: put a subquery in parentheses after an operator, a comma, IN, EXISTS, FROM or JOIN.");
    }
  }

  /** How a single-part name after FROM or JOIN at `at` resolves: a CTE defined before that point (or the one being
   * defined, in its recursive part after UNION ALL), else an object. SQL Server does not let a CTE see a later one. */
  const cteAt = (name: string, at: number): "cte" | "object" | string => {
    const inside = ctes.findIndex(({ open, close }) => at > open && at < close);
    if ((inside < 0 ? ctes : ctes.slice(0, inside)).some((cte) => cte.name === name)) return "cte";
    const own = ctes[inside];
    if (own?.name !== name) return "object";
    if (own.recursiveFrom >= 0 && at > own.recursiveFrom) return "cte";
    return "A common table expression can name itself only in its recursive part, after UNION ALL.";
  };

  const references: Reference[] = [];
  const allSelectAliases = new Set<string>();
  const levels: Level[] = [{ scope: newScope(null, [], Infinity), cutoff: Infinity, pendingOn: false, cases: 0 }];
  const scopeAt: Scope[] = [];
  const cutoffAt: number[] = [];
  const clause: string[] = ["select"];
  const parens: Paren[] = [];
  let derivedCount = 0;
  let depth = 0;
  let setOperatorAtTop = false;
  let orderAtTop = false;
  let topAtMain = false;
  /** A TOP in a SELECT of the statement itself, or of a parenthesized part of its set operators. */
  let topInPart = false;
  const define = (name: string, shown: string, target: string | null, at: number): string | null => {
    const { aliases } = levels[depth]!.scope;
    if (aliases.has(name)) return `${shown} names two views or subqueries in one FROM: give each its own alias.`;
    aliases.set(name, { target, at });
    return null;
  };

  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!;
    const word = token.kind === "word" ? lower(token.value) : "";
    const level = levels[depth]!;
    scopeAt[at] = level.scope;
    cutoffAt[at] = level.cutoff;
    if (isPunct(token, "(")) {
      const previous = tokens[at - 1];
      const outer = parens.at(-1);
      const derived = isWord(previous, "from") || isWord(previous, "join");
      let kind: ParenKind = derived ? "derived" : cteAs.has(at - 1) ? "cte" : afterSetOperator(at) ? "member" : "expression";
      let base = level.scope;
      let baseCutoff = level.cutoff;
      if (isPunct(previous, "(") && outer?.depth === depth) ({ kind, base, baseCutoff } = outer);
      parens.push({ fn: previous?.kind === "word" ? lower(previous.value) : "", depth: ++depth, arg: 0, derived, kind, base, baseCutoff });
      levels[depth] = { scope: level.scope, cutoff: level.cutoff, pendingOn: false, cases: 0 };
      clause[depth] = "expression";
      continue;
    }
    if (isPunct(token, ")")) {
      if (level.cases) return fail("Close each CASE with END.");
      const closing = parens.at(-1)?.depth === depth ? parens.pop() : undefined;
      depth--;
      if (depth < 0) return fail("Parentheses are not balanced.");
      if (closing?.derived) {
        derivedCount++;
        let next = at + 1;
        if (isWord(tokens[next], "as")) next++;
        if (!isName(tokens[next])) return fail("Give each subquery in FROM an alias, for example (SELECT ...) AS t.");
        if (isPunct(tokens[next + 1], "(")) return fail(COLUMN_LIST);
        const problem = define(lower(tokens[next]!.value), tokens[next]!.value, null, next);
        if (problem) return fail(problem);
        nameTokens.add(next);
        clause[depth] = "from-next";
        at = next;
      }
      continue;
    }
    if (isPunct(token, ",")) {
      const paren = parens.at(-1);
      if (paren?.depth === depth) paren.arg++;
      // After a view, a subquery or an ON condition, a comma would add another view outside JOIN ... ON.
      if (clause[depth] === "from-next" || clause[depth] === "on") return fail("Join views with JOIN ... ON, not commas.");
      continue;
    }
    if (word === "select") {
      if (level.cases) return fail("Close each CASE with END.");
      let scope: Scope;
      if (afterSetOperator(at)) {
        scope = newScope(level.scope.parent, level.scope.hidden, level.scope.parentCutoff);
        scope.head = level.scope.head;
      } else if (depth === 0) {
        scope = newScope(null, [], Infinity);
      } else {
        const paren = parens.at(-1);
        if (paren?.depth !== depth) return fail(ONE_STATEMENT);
        const { base } = paren;
        scope = paren.kind === "cte" ? newScope(null, [], Infinity)
          : paren.kind === "derived" ? newScope(base.parent, [base, ...base.hidden], base.parentCutoff)
          : paren.kind === "member" ? newScope(base.parent, base.hidden, base.parentCutoff)
          : newScope(base, [], paren.baseCutoff);
      }
      scope.head ??= scope;
      levels[depth] = { scope, cutoff: Infinity, pendingOn: false, cases: 0 };
      scopeAt[at] = scope;
      clause[depth] = "select";
      const top = isWord(tokens[at + 1], "distinct") || isWord(tokens[at + 1], "all") ? at + 2 : at + 1;
      if (isWord(tokens[top], "top") && parens.every(({ kind }) => kind === "member")) topInPart = true;
      if (at === mainSelect) {
        let next = at + 1;
        if (isWord(tokens[next], "distinct") || isWord(tokens[next], "all")) next++;
        if (isWord(tokens[next], "top")) {
          topAtMain = true;
          // Exactly `TOP n` or `TOP (n)`: an expression such as (1 + 999999999) would pass a check of its first number.
          const bracketed = isPunct(tokens[next + 1], "(");
          const value = tokens[next + (bracketed ? 2 : 1)];
          const after = tokens[next + (bracketed ? 4 : 2)];
          if (value?.kind !== "number" || !/^\d+$/u.test(value.value) || Number(value.value) > policy.maxRows ||
              (bracketed && !isPunct(tokens[next + 3], ")")) || isWord(after, "percent")) {
            return fail(`Use TOP (n) with n of at most ${policy.maxRows}.`);
          }
        }
      }
      continue;
    }
    if (word === "union" || word === "except" || word === "intersect") {
      if (depth === 0) setOperatorAtTop = true;
      continue;
    }
    if (word === "case") { level.cases++; continue; }
    if (word === "when" || word === "then" || word === "else") {
      if (!level.cases) return fail(`${token.value.toUpperCase()} is allowed only inside a CASE expression.`);
      continue;
    }
    if (word === "end") {
      if (!level.cases) return fail("END is allowed only to close a CASE expression.");
      level.cases--;
      continue;
    }
    if (word === "from" || word === "join") {
      if (word === "from" && clause[depth] === "expression") return fail("FROM is allowed only in a SELECT.");
      if (word === "from") level.pendingOn = false;
      else if (!isWord(tokens[at - 1], "cross")) {
        // `a JOIN b JOIN c ON ... ON ...` nests the joins, and the inner ON sees fewer views than their order suggests.
        if (level.pendingOn) return fail("Write each JOIN with its own ON right after it.");
        level.pendingOn = true;
      }
      clause[depth] = "from";
      level.cutoff = Infinity;
      const start = at + 1;
      if (isPunct(tokens[start], "(")) {
        if (!isWord(tokens[start + 1], "select")) return fail(`Write a subquery after ${word.toUpperCase()} as (SELECT ...) AS alias; parenthesized joins are not allowed.`);
        continue;
      }
      const parts: Token[] = [];
      let end = start;
      while (end < tokens.length && isName(tokens[end])) {
        parts.push(tokens[end]!);
        if (!isPunct(tokens[end + 1], ".")) { end++; break; }
        end += 2;
      }
      if (!parts.length) return fail(`Name an approved view after ${word.toUpperCase()}.`);
      if (parts.length > 2) return fail("Use schema.view names only; database and server names are not allowed.");
      for (let part = start; part < end; part++) nameTokens.add(part);
      const raw = parts.map(({ value }) => value).join(".");
      const resolved = parts.length === 1 ? cteAt(lower(parts[0]!.value), at) : "object";
      if (resolved !== "cte" && resolved !== "object") return fail(resolved);
      const cte = resolved === "cte";
      const key = cte ? `cte:${lower(parts[0]!.value)}` : sqlObjectKey(raw);
      if (!cte && !approved.has(key)) {
        return fail(`${raw} is not an approved view for this agent. Approved: ${[...approved.values()].map(({ name }) => name).join(", ") || "none"}.`);
      }
      let alias: string | null = null;
      let after = end;
      if (isWord(tokens[after], "as")) after++;
      if (isName(tokens[after])) {
        alias = lower(tokens[after]!.value);
        nameTokens.add(after);
        after++;
      } else if (after !== end) {
        return fail("Name the alias after AS.");
      }
      // The row filter reads the view as (SELECT * ...) AS alias: a column list after it would rename every column.
      if (isPunct(tokens[after], "(")) return fail(COLUMN_LIST);
      references.push({ start, end, after, key, alias });
      const exposed = alias === null ? parts.at(-1)! : tokens[after - 1]!;
      const problem = define(lower(exposed.value), exposed.value, cte ? null : key, start);
      if (problem) return fail(problem);
      clause[depth] = "from-next";
      at = after - 1;
      continue;
    }
    if (word === "on") {
      if (!level.pendingOn) return fail("Put ON right after the JOIN it belongs to.");
      level.pendingOn = false;
      level.cutoff = at;
      clause[depth] = word;
      continue;
    }
    if (["where", "group", "having", "order"].includes(word)) {
      if (word === "order" && depth === 0) orderAtTop = true;
      clause[depth] = word;
      level.cutoff = Infinity;
      continue;
    }
    if (word === "as") {
      if (cteAs.has(at)) continue;
      const paren = parens.at(-1);
      if (paren?.depth === depth && ["cast", "try_cast"].includes(paren.fn)) continue;
      if (!isName(tokens[at + 1])) return fail("Name the alias after AS.");
      level.scope.selectAliases.add(lower(tokens[at + 1]!.value));
      allSelectAliases.add(lower(tokens[at + 1]!.value));
      nameTokens.add(at + 1);
      at++;
      continue;
    }
    if (isPunct(token, "*")) {
      const previous = tokens[at - 1];
      const next = tokens[at + 1];
      if (isPunct(previous, "(") && isPunct(next, ")")) continue;
      if (isPunct(previous, ".") || isPunct(previous, ",") || isWord(previous, "select") || isWord(previous, "distinct") ||
          isWord(previous, "all") || isWord(next, "from") || isPunct(next, ",")) {
        return fail("Name the columns you need; * is not allowed.");
      }
    }
  }
  if (depth !== 0) return fail("Parentheses are not balanced.");
  if (levels[0]!.cases) return fail("Close each CASE with END.");
  // The row limit of a UNION, EXCEPT or INTERSECT goes on its whole result, as OFFSET ... FETCH, which takes no TOP
  // beside it and would not be bounded by a TOP on one part.
  if (setOperatorAtTop && topInPart) {
    return fail(`Remove TOP: a query with UNION, EXCEPT or INTERSECT is limited to ${policy.maxRows} rows as a whole. A TOP of its own goes in a subquery in FROM.`);
  }

  /** The alias `name` as SQL Server binds it at a token: the innermost SELECT that defines it, walking outward. Refused
   * where a FROM subquery would skip a SELECT that also defines it, or where an ON comes before the view is joined. */
  const resolve = (name: string, shown: string, from: Scope, cutoff: number) => {
    let limit = cutoff;
    for (let scope: Scope | null = from; scope; scope = scope.parent) {
      const found = scope.aliases.get(name);
      if (found) return found.at < limit ? found : `${shown} is joined after this ON: an ON can use only the views joined before it.`;
      if (scope.hidden.some(({ aliases }) => aliases.has(name))) {
        return `${shown} is not visible here: a subquery in FROM cannot use the other views or subqueries of that FROM.`;
      }
      limit = scope.parentCutoff;
    }
    return `${shown} is not a table alias in this SELECT or one around it. ${QUALIFY}`;
  };
  /** A bare name that is the whole ORDER BY item, the only place SQL Server reads it as a select-list alias. */
  const wholeOrderItem = (at: number) => {
    const before = tokens[at - 1];
    const after = tokens[at + 1];
    return (isPunct(before, ",") || (isWord(before, "by") && isWord(tokens[at - 2], "order"))) &&
      (after === undefined || isPunct(after, ",") || isPunct(after, ")") || isWord(after, "asc") || isWord(after, "desc"));
  };

  const singleSource = references.length === 1 && derivedCount === 0 && ctes.length === 0
    ? approved.get(references[0]!.key) : undefined;
  const referenced = references.flatMap(({ key }) => approved.get(key) ?? []);
  const columnsOf = (key: string) => new Set(approved.get(key)!.columns.map(lower));
  const anyColumn = new Set(referenced.flatMap(({ columns }) => columns.map(lower)));
  const usedColumns = new Set<string>();

  const calls: Call[] = [];
  depth = 0;
  clause.length = 0;
  clause[0] = "select";
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (isPunct(token, "(")) {
      const previous = tokens[at - 1];
      calls.push({ fn: previous?.kind === "word" ? lower(previous.value) : "", depth: ++depth, arg: 0 });
      clause[depth] = "expression";
      continue;
    }
    if (isPunct(token, ")")) { if (calls.at(-1)?.depth === depth) calls.pop(); depth--; continue; }
    if (isPunct(token, ",")) { const call = calls.at(-1); if (call?.depth === depth) call.arg++; continue; }
    if (token.kind !== "word" && token.kind !== "quoted") continue;
    const value = lower(token.value);
    if (token.kind === "word" && ["select", "from", "where", "group", "having", "order", "on", "join"].includes(value)) {
      clause[depth] = value;
      continue;
    }
    if (nameTokens.has(at)) continue;
    const call = calls.at(-1);
    const inCall = call?.depth === depth;
    if (token.kind === "quoted" && isPunct(tokens[at + 1], "(")) return fail(`${token.value} is not an allowed function.`);
    if (token.kind === "word") {
      if (KEYWORDS.has(value) && (!WINDOW_WORDS.has(value) || (inCall && call!.fn === "over"))) continue;
      if (inCall && DATEPART_FUNCTIONS.has(call!.fn) && call!.arg === 0 && DATEPARTS.has(value)) continue;
      if (inCall && ["convert", "try_convert"].includes(call!.fn) && call!.arg === 0 && TYPES.has(value)) continue;
      if (inCall && ["cast", "try_cast"].includes(call!.fn) && isWord(tokens[at - 1], "as") && TYPES.has(value)) continue;
      if (isPunct(tokens[at + 1], "(")) {
        if (!FUNCTIONS.has(value)) return fail(`${token.value} is not an allowed function.`);
        continue;
      }
      if (value === "max" && isPunct(tokens[at - 1], "(") && isPunct(tokens[at + 1], ")") &&
          tokens[at - 2]?.kind === "word" && TYPES.has(lower(tokens[at - 2]!.value))) continue;
    }
    if (isPunct(tokens[at + 1], ".")) {
      const column = tokens[at + 2];
      if (!column || (column.kind !== "word" && column.kind !== "quoted")) return fail(`Name a column after ${token.value}.`);
      // `alias.name(...)` is how T-SQL calls a schema's function, whatever the alias names.
      if (isPunct(tokens[at + 3], "(")) return fail(`${token.value}.${column.value} is not an allowed function.`);
      if (isPunct(tokens[at + 3], ".")) return fail("Qualify columns as alias.column.");
      const found = resolve(value, token.value, scopeAt[at]!, cutoffAt[at]!);
      if (typeof found === "string") return fail(found);
      const columnName = lower(column.value);
      const { target } = found;
      if (target ? !columnsOf(target).has(columnName) :
          !anyColumn.has(columnName) && !cteColumns.has(columnName) && !allSelectAliases.has(columnName)) {
        return fail(`${column.value} is not an approved column${target ? ` of ${approved.get(target)!.name}` : ""}.`);
      }
      usedColumns.add(columnName);
      at += 2;
      continue;
    }
    if (singleSource && columnsOf(sqlObjectKey(singleSource.name)).has(value)) { usedColumns.add(value); continue; }
    // A select alias only as a whole ORDER BY item of its own SELECT (or the first SELECT of its UNION), never in OVER:
    // anywhere else SQL Server reads the name as a column of the views.
    const scope = scopeAt[at]!;
    if (clause[depth] === "order" && !(inCall && call!.fn === "over") && wholeOrderItem(at) && (scope.head ?? scope).selectAliases.has(value)) continue;
    if (singleSource) return fail(`${token.value} is not an approved column of ${singleSource.name}. Use AS before a column alias.`);
    return fail(`${token.value} must be qualified. ${QUALIFY}`);
  }

  const out: string[] = [];
  const parameters = new Set(tokens.filter(({ kind }) => kind === "param").map(({ value }) => lower(value)));
  for (let at = 0; at < tokens.length; at++) {
    const reference = references.find(({ start }) => start === at);
    if (reference) {
      const object = approved.get(reference.key);
      if (!object) {
        out.push(tokens.slice(reference.start, reference.after).map(({ text: part }) => part).join(" "));
      } else {
        const target = object.name.split(".").map((part) => quote(part.trim().replace(/^\[(.*)\]$/u, "$1"))).join(".");
        const alias = reference.alias ?? lower(tokens[reference.end - 1]!.value);
        if (object.rowFilter) {
          const bound = "parameter" in object.rowFilter ? [object.rowFilter.parameter] : object.rowFilter.parameters;
          for (const name of bound) parameters.add(lower(name));
          const test = "parameter" in object.rowFilter ? `= @${object.rowFilter.parameter}` : `IN (${bound.map((name) => `@${name}`).join(", ")})`;
          out.push(`(SELECT * FROM ${target} WHERE ${quote(object.rowFilter.column)} ${test}) AS ${quote(alias)}`);
        } else {
          out.push(`${target} AS ${quote(alias)}`);
        }
      }
      at = reference.after - 1;
      continue;
    }
    out.push(tokens[at]!.text);
    if (at === mainSelect && !topAtMain && !setOperatorAtTop) {
      if (isWord(tokens[at + 1], "distinct") || isWord(tokens[at + 1], "all")) out.push(tokens[++at]!.text);
      out.push(`TOP (${policy.maxRows})`);
    }
  }

  // OFFSET ... FETCH needs an ORDER BY, and after a set operator it may name only a selected column: the first one.
  // It asks one past the cap, so the driver, which keeps `maxRows`, can say the result was cut.
  if (setOperatorAtTop) out.push(...(orderAtTop ? [] : ["ORDER", "BY", "1"]), "OFFSET", "0", "ROWS", "FETCH", "NEXT", String(policy.maxRows + 1), "ROWS", "ONLY");

  return {
    ok: true,
    sql: spaced(out),
    objects: [...new Set(referenced.map(({ name }) => name))],
    columns: [...usedColumns],
    parameters: [...parameters],
  };
}

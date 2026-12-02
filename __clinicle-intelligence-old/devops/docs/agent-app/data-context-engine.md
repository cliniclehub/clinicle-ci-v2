# Data Context Engine (V2)

The Data Context Engine answers business questions about a SQL Server database from a **published semantic catalog**.
The model never writes SQL and never sees rows. Questions are resolved into a typed plan of catalog ids, the plan
compiles to parameterized T-SQL, and the SQL guard checks that T-SQL and fences it before it runs read-only.

It is V1's engine (`be/ai/server/agent-platform/analytics/`, V1 PR #8 plus PR #39's planner refusal), ported with
the bug fixes listed under [Differences from V1](#differences-from-v1).

## Files

All under `be/ai/server/agent-platform/analytics/`.

| File | Role |
|---|---|
| `discovery.ts` | Schema snapshots, fingerprint, diff, drift impact on approved mapping sets |
| `profiling.ts` | Column classification (`strategyFor`) and bounded profiling inside the row filter |
| `ollama.ts` | Analytics settings (Ollama URL, model, planner mode, timeout, time zone) and the loopback JSON model |
| `metadata-agent.ts` | Proposals from the local model, checked against the snapshot and profile; accept into a draft |
| `catalog.ts` | Catalog lookups and `validateSemantics` (blocks saving a broken catalog) |
| `language.ts` | English or Arabic detection and every text a person reads |
| `resolver.ts` | Normalizing and stemming (English and Arabic), periods, series, rankings, metrics, values, columns |
| `planner.ts` | Deterministic planner, follow-ups, clarifying questions, the LLM fallback, change-request refusal |
| `compiler.ts` | Plan to one parameterized SELECT |
| `time.ts` | Presets and calendar days in the catalog's time zone, daylight-saving-safe boundaries |
| `answers.ts` | `ask()`: plan, compile, run, word the answer, record provenance and history |
| `clinic.testkit.ts` | The clinic demo's columns and a reviewed clinic catalog with English and Arabic words, for tests |
| `../semantic/` | The governed semantic layer on top of all of the above: the registry of approved meaning, questions and approvals, the search index, and the onboarding and analytics workflows. See [semantic-layer.md](semantic-layer.md) |

Tests: `analytics.test.ts` (V1's 22 tests), `analytics.fixes.test.ts` (one or more tests per V2 fix),
`analytics.stability.test.ts` (the model client, a view wider than one call, profiling failures, structure changes)
and `analytics.integration.test.ts` (opt-in, live on the clinic demo database).

## How it works

### 1. Discovery

`discovery.snapshot()` reads `INFORMATION_SCHEMA` and `MS_Description` through the connection's read-only login (the
query is in `mssql-driver.ts`). It stores an immutable snapshot of the objects the login can see: column names, types,
nullability, sizes (a text length, a decimal's precision and scale, a time's fractional seconds) and descriptions.
Where the login may see them, it also records a view's underlying tables and a table's primary, unique and foreign
key columns. A login granted only views sees neither, and nothing depends on them: a view exposes no constraints of
its own, so they are extra evidence, never required.

If the login can see more than 20,000 columns the snapshot is refused with the reason, instead of storing a list cut
off part-way through a view. Give the connection a login that is granted the approved views only.

The fingerprint is a SHA-256 of structure only, sizes included. A new snapshot is diffed against the previous one
(objects added or removed; columns added, removed, retyped, resized or with changed nullability), and `impact()`
lists approved mapping sets that name structure the snapshot no longer has. A size the older snapshot never recorded
is not a change. When a snapshot differs from the one before, the semantic layer marks every approved definition that
reads a changed column as stale ([semantic-layer.md](semantic-layer.md#signature-and-staleness)). Snapshots are taken
on request; nothing is scheduled.

### 2. Profiling and value sampling

`strategyFor(column, classification?, objectName?)` decides what may be read from each column:

| Strategy | Read | Kept |
|---|---|---|
| `schema_only` | nothing | name and type only |
| `identifier` | null rate, distinct count, average length, shortest and longest (text) | no values; how many sampled rows share their value with another row |
| `free_text` | null rate, average, shortest and longest length | no values |
| `temporal` | null rate, min, max | no values |
| `numeric` | null rate, min, max, average; for an integer, the distinct count | no values, unless it is a code (below) |
| `categorical` | null rate, distinct count, shortest and longest | the top values with counts (at most 50, default 20) |

An integer column with at most 30 distinct values in the sample is a **code** (`coded: true`): its values are counted
like a short text code's, so a person can be asked what `Status = 3` means. V1 and the first V2 kept only its minimum,
maximum and average, which say nothing about a status.

A person's classification wins: `confidential` or `restricted` is `schema_only`; `internal` turns the name rules off.
Without one, the column name is split into words (`ClinicName` → clinic, name; `patient_code` → patient, code) and:

- **never sampled** (`schema_only`): secrets; contact details (e-mail, phone, address, username); personal or
  government identifiers (MRN, national id, passport, card, IBAN); dates of birth; pay; **clinical details**
  (diagnosis, ICD, complaint, symptom, prescription, medication, allergy, treatment, medical); **a person's name** (a
  column that is only a person word such as `doctor`, `patient`, `physician`, `provider`, `staff`, `nurse`, or a person
  word with `name`); **an identifier of a person** (`patient_id`, `patient_code`, `doctor_id`); and a bare or unqualified
  `name` (`FullName`, `display_name`) unless the object itself is organisational (`dbo.clinics.name`);
- **sampled** (`categorical`): organisational names and attributes (`ClinicName`, `clinic`, `DepartmentName`,
  `department`, `branch`, `specialty`, `city`, `status`, `visit_type`, `insurance_provider`), attributes of a person that
  are not the person (`gender`, `patient_gender`, `user_role`), and **yes/no flags**: a `bit` column is profiled as a flag
  with its `true`/`false` counts, before any identifier rule;
- `identifier`: `uniqueidentifier`, or a last word of id, key, code, number, ref (`visit_id`, `ClinicId`), when the
  type is one SQL Server can count and measure (a number, text or a GUID). A `timestamp`, `xml`, `text` or binary
  column named like an identifier is `schema_only`: counting it made the whole profile fail;
- `free_text`: `(max)` or longer than 100 characters, or a last word such as notes, comment, description, body.

Profiling reads `SELECT TOP (@sample) … FROM <object>` (first rows in the server's order, not a random sample) and
stores aggregates per column in `column_profiles`. No row is copied, and nothing personal yields a value.

**Limits.** One statistics query, then one value query per categorical or coded column, at most two at a time
(`concurrency`, 1 to 4) and none started after the profile's time budget (`budgetMs`, 120 seconds by default); a
column whose values were skipped says so. Each query has the connection's own timeout and row cap.

**Failures.** A profile is written whole or not at all. A database error (a denied `SELECT`, a timeout, a type that
cannot be aggregated) fails the profile with the server's own reason and a hint, is audited, and leaves the previous
profile as it was. V1 let it out as an unexplained HTTP 500 with some columns already written.

**Row filters.** A profile is taken **inside the tenant fence**: every row filter on the object, from the request's
`rowFilter` and from every mapping set on the connection (latest and approved versions), is added as
`WHERE [column] = @rfN`, bound to the asking admin's workspace id or e-mail exactly as a question's row filter is. The
filter column itself is never sampled. If a filter is by e-mail and the request has no person e-mail, or names a
column the object lacks, profiling is refused. If no filter is known and the object has a column that looks like a
tenant fence (`TenantId`, `workspace_id`), profiling is refused with the reason, unless a person classifies that column
`internal` (every row belongs to this workspace). The profile records the filter in `sample_method` and the audit.

### 3. Metadata agent

`metadataAgent.propose()` sends a local Ollama model (loopback only, JSON schema output, temperature 0, one corrective
retry) the evidence for one object: column names and types, existing descriptions, and the profile (strategy, null
rate, distinct count, min/max, and at most twelve top values per column). The prompt (`metadata-v3`) asks for plain
descriptions, roles, synonyms **in English and Arabic**, observed values and candidate metrics, never to say what a
code means, and to raise a question only where the answer would change a number.

**A view wider than one call.** Up to ten columns go in one call, as before. A wider view is described ten columns at
a time, then summarized in one more call (a 40-column view: five calls of about 1,700 tokens each). A batch whose
reply is cut is halved. A column the model leaves out is asked for once more and then recorded as not described,
with nothing claimed about it. A reply that says too much (nine synonyms where eight are kept) is trimmed, not failed.

**The model's context.** Every call sets the context window (`num_ctx`, 8,192 tokens by default) and the reply's
limit (`num_predict`). Without `num_ctx` Ollama loads a model at 4,096 tokens and cuts a longer prompt or reply
without saying so: that is why a 40-column view came back with 21 columns described and no error. A prompt that
cannot fit is refused before it is sent; a reply stopped at the limit, or a prompt that filled the window, is an
error and is not asked again; only an invalid reply is asked for once more, with what the model said. Failures carry
a category (`not_configured`, `unavailable`, `timeout`, `http`, `context_overflow`, `truncated`, `invalid_output`).

**The same evidence is the same proposal.** A pending proposal for the same snapshot, profile and prompt version is
returned without calling the model (`force` asks anyway). Calls and tokens are recorded with the proposal.

`checkProposal()` drops anything the evidence does not support: unknown columns, values the profile never saw, metrics
over missing or non-numeric columns, metric filters on unobserved values, and a filter that lists every value a column
has (it filters nothing). The role follows the profile (identifier, text, time) and a `bit` column is always a
`dimension`. Every drop is listed in `rejected`.

A metric the evidence cannot support is kept as a candidate with the reason in `needsClarification`: a filter on a
code nobody explained ("Nobody has said what Status = 3 means"), a count that names a column, or a count called a
rate. Accepting the proposal does not add such a metric to the draft; onboarding turns it into a question. The proposal is stored as
`pending` with its provenance (model, prompt version, snapshot fingerprint, evidence used).

### 4. Review and approval

`metadataAgent.accept()` turns a pending proposal into a **mapping-set draft**; it never publishes.

- Personal columns stay out: a profiled column's strategy decides, and a column never profiled is classified by
  `strategyFor` (with the catalog's own classification when it has one). The row-filter column stays out too.
- Synonyms join only when the reviewer asks (`includeSynonyms`).
- Accepting into a set that already has the object **adds** to what a person reviewed: existing columns keep their
  descriptions, roles, synonyms and classifications (the proposal fills only blanks), existing values keep their
  aliases, existing metrics (hand-made rates included) stay, and the time column and row filter stay unless the accept
  names new ones. New columns, values and metrics are appended. To remove something, edit the draft.

A person then edits metrics, values and aliases in the draft and approves it. Approval retires the previous approved
version; bots bind the mapping-set id and always use its latest approved version.

### 5. Resolver

`resolve(question, catalogs)` searches only the catalogs the bot and person are granted.

- **Normalizing**: camelCase split, lowercase, NFKD without marks, punctuation to spaces. Arabic: alef forms
  (أ إ آ ٱ) become ا, ى becomes ي, ة becomes ه, tatweel is dropped, Arabic-Indic digits become 0-9, and letters are split
  from digits (`و2026-01-01`).
- **Stemming**: English drops a plural `s` and `ies` → `y` (V1). Arabic strips the article with its attached
  prepositions (ال، بال، وال، لل…), a long word's conjunction و, and one ending (ات، ون، ين، ان، ية، ها، ة، ي). Broken
  plurals (أطباء، أقسام) are not stemmed: put them in the column's or metric's synonyms.
- **Matching**: each metric's name, id and synonyms; each value's canonical form and approved aliases; exact runs,
  all words anywhere, or a typo in a long word (V1's scores and thresholds).
- **Periods** (English and Arabic): presets (today/اليوم, yesterday/أمس، البارحة, this/last week and month), this and
  last year (هذه السنة، العام الماضي) and quarter (هذا الربع، الربع الماضي), year to date, a bare year (`in 2026`,
  `في ٢٠٢٥`), year ranges, named months (English, Arabic and Levantine: أكتوبر، تشرين الأول), `since <date or year>`
  (منذ), `after <date>`, two dates, `last N days/weeks/months/years` (آخر 7 أيام، آخر أسبوعين، آخر 3 أشهر). `until <date>`
  alone, two different periods, or a period word nothing explains (`fiscal year`, `السنة المالية`) make the planner
  ask instead of answering for all time.
- **Series**: daily/weekly/monthly, per/each/by day, week or month, يومياً، شهرياً، حسب الشهر، لكل يوم.
- **Breakdowns**: `by|per|for each X` and `حسب|بحسب|لكل X`, matched against approved column names and synonyms.
- **Rankings**: top, highest, most, largest, best, lowest, least, fewest and أعلى، أكثر، أكبر، أقل، أدنى, with an optional
  count (`top 3`, `أعلى 3`), rank by the column the question names ("which clinic has the most visits") or by a period
  ("which month had the most visits").
- **Unexplained words**: words that are not filler (English and Arabic question, function, count and period words),
  not in the catalog's vocabulary and not numbers. An aggregation word (average/متوسط, maximum, minimum) counts as
  explained only when a matched metric aggregates that way.

### 6. Planner

`planQuestion()`:

1. Refuses a request to change data (`READ_ONLY_REFUSAL`): English imperatives such as delete, remove, update, drop
   at the start (with please / can you), except reads such as "Update me on…", "update on…", "Drop in visits…"; Arabic
   imperatives and verbal nouns (احذف، امسح، أزل، عدّل، حدّث، أضف، أدخل، "هل يمكنك حذف…"), except حدّثني (tell me) and
   "تحديث عن".
2. No granted catalog with metrics → unsupported.
3. Deterministic plan (modes `deterministic` and `auto`): the top metric; a value-only count when exactly one plain
   count metric fits; a follow-up on the conversation's previous plan within 30 minutes; a clarifying question for tied
   metrics, a value that contradicts the metric's own filter, or a period it cannot read; values become filters; a "by"
   phrase becomes a breakdown unless its words are the metric's own ("top department by paid revenue" is not grouped
   by `paid`); a ranking sets `order` and `limit`.
4. If nothing matched and a model is configured (`auto`, `ollama`), the local model plans through an enum of the
   catalog's own ids (prompt `planner-v3`), with `today` in the catalog's time zone.
5. `validatePlan()` checks every id against the granted catalog, whoever wrote the plan.

Relative periods become calendar dates in the object's time zone (`time.timezone`); the configured analytics time zone
(default: the server's own zone) is used when catalogs disagree or name none.

### 7. Compiler

`compilePlan()` builds one SELECT over one approved object, identifiers from the catalog only and every value a bound
parameter: `COUNT_BIG(*)`, `COUNT_BIG(DISTINCT …)`, `SUM`, `AVG(CAST(… AS FLOAT))`, `MIN`, `MAX`, rates whose
numerator and denominator are each a count, a distinct count or a sum over the same view (one scan, each part's own
filters inside a `CASE`), and transition counts (`LAG` over each entity's rows; see
[semantic-layer.md](semantic-layer.md#derived-metrics)). A metric's filters may compare (`gt`, `gte`, `lt`, `lte`,
bound as numbers) and test for empty values (`is_null`, `not_null`); `nullHandling: "zero"` reads an empty value as
zero in a sum or an average. Shapes: one value, a breakdown (`TOP (limit) … GROUP BY … ORDER BY`
the value, or for a ranked rate the rate itself, `DESC` or `ASC`), or a series bucketed by day
(`CAST(… AS DATE)`), Monday-based week (`DATEADD(day, -(DATEDIFF(day, 0, x) % 7), CAST(x AS DATE))`, independent of
`@@DATEFIRST`) or month (`DATEFROMPARTS(YEAR(x), MONTH(x), 1)`). The SQL guard checks the statement again, injects
`TOP` and the row filter, and the driver runs it in a rolled-back read-only transaction.

### 8. Answers

Every question runs through the analytics graph ([semantic-layer.md](semantic-layer.md#workflow-b-a-question)), which
adds the readiness gate, the semantic memory and the checks on the result around the steps described here. The answer
says what the question came to in `outcome`: `completed`, `needs_clarification`, `pending_approval`, `blocked` or
`failed`.

`analytics.render()` words the answer in the question's language: an Arabic question (it starts in Arabic or has at
least as many Arabic words as Latin ones) gets Arabic text, using the first Arabic synonym of the metric and of each
column, with Western digits; values are shown as stored. Examples from the demo:

- `Visits by clinic: Amman Central Clinic 1,899, Irbid North Clinic 1,519, Zarqa Family Clinic 1,497, Aqaba Coastal Clinic 1,085.`
- `الإيرادات المدفوعة حسب القسم، الأعلى أولاً: Dentistry 32,441.29.`
- `نسبة عدم الحضور: 11.1% (الغياب: 664 من أصل عدد الزيارات: 6,000).`

Each answer carries the executed SQL (with the tenant fence) and provenance: query id, catalog and version, bot
version, planner, time range, rows and duration, and, when the model planned, the model and planner prompt version.
`analytics_queries` keeps a hash of the question, the plan, a hash of the SQL, the row count, the duration, the model
and the prompt version; never the question text or rows.

## Differences from V1

Every behaviour change from V1 (`git show b36e94e:be/ai/server/agent-platform/analytics/…`), each with a test in
`analytics.fixes.test.ts` (and live in `analytics.integration.test.ts` where the database matters).

| # | V1 | V2 |
|---|---|---|
| 1 | "this year", "last year", "in 2026", quarters and named months were filler: the answer silently covered all time | Read as calendar periods; `last N weeks/months/years` added |
| 2 | "since 2026-11-01" meant that single day | From that date to today; `after` starts the next day; `since 2025` starts on 1 January |
| 3 | An unexplained period word ("fiscal year") or two periods were ignored | The planner asks; `until <date>` alone asks for a start |
| 4 | The LLM planner's `today` was the UTC date | Today in the catalog's time zone, or the configured analytics `timezone` (default the server's zone; new optional setting) |
| 5 | Week series used `DATETRUNC(week, …)`, which follows `@@DATEFIRST` (Sunday on a default server) while presets start on Monday; month series needed SQL Server 2022 | Monday weeks whatever `DATEFIRST`; `DATEFROMPARTS` months; no `DATETRUNC` |
| 6 | English only: Arabic questions resolved nothing | Arabic normalization, stemming, filler, periods, series, breakdowns, rankings, refusals, and Arabic answer text |
| 7 | "Which department has the highest …", "top 3 clinics …" returned a total and ignored the ranking word | Rankings (`order`, `limit` on the plan; new optional `order` field) |
| 8 | "Top department by paid revenue" grouped by the `paid` flag; "by visits" could group by `visit_id` | A "by" phrase made of the metric's own words is not a breakdown |
| 9 | "monthly visits", "each month" were filler | Series |
| 10 | `ClinicName`, `DepartmentName` (any name containing `name`) were dropped as personal and left out of the catalog | Organisational names are sampled |
| 11 | `doctor` (a person's name) was sampled and sent to the model | Person names are never sampled |
| 12 | `paid` (bit) was an identifier because the name ends in "id" | `bit` columns are flags, profiled with true/false counts; the model's role for them is `dimension` |
| 13 | `MRN`, `Diagnosis` were not flagged | Personal identifiers and clinical details are never sampled |
| 14 | Profiling read the first rows across every tenant | Profiling applies the request's and every mapping set's row filter, refuses an unfenced tenant-looking object, never samples the filter column |
| 15 | Accepting a proposal for an object never profiled approved every column, personal ones included | Unprofiled columns are classified by name and type; personal ones stay out |
| 16 | Accepting again replaced the object's columns, values (with hand-added aliases) and metrics (with hand-made rates) | Accepting again adds; reviewed descriptions, aliases, metrics, time column and row filter are kept |
| 17 | `PLANNER_PROMPT_VERSION` was exported but never recorded, nor the model name | Recorded in `analytics_queries` (`model`, `prompt_version`), in history, provenance and the audit |
| 18 | PR #39's refusal also refused reads such as "Update me on visits this week" | Those are answered; Arabic change requests are refused in Arabic |
| 19 | Series labels from the tedious driver showed as `2026-03-01T00:00:00.000Z` | Shown as `2026-03-01` |
| 20 | Prompts `planner-v2`, `metadata-v1` | `planner-v3` (Arabic, ranking, local today), `metadata-v2` (Arabic synonyms, flags) |
| 21 | "How many visits did each clinic have" (a bare `each`, or `في كل`) answered one total | A breakdown, like `per` and `لكل`; `each month` stays a series |
| 22 | A breakdown phrase also matched any longer column containing it (`clinic` → `clinic_city`, `visit` → `visit_id`), and the column order decided | A column the phrase names wins; a longer column counts only when none does, and never an identifier or the time column |
| 23 | "Amman Central Clinic" also filtered by the city `Amman`, a value inside it | A value whose words sit inside a longer matched value is dropped |
| 24 | Every word of a metric's matched name weighed, so "كم عدد الزيارات المكتملة" tied `عدد الزيارات` (Visits) with `الزيارات المكتملة` (Completed visits) and asked which | Filler words ("عدد", "number of") carry no weight; the more specific metric wins |

Changes outside the analytics folder, all additive: `AnalyticsPlan.order`, `AnalyticsSettings.timezone`,
`AnalyticsAnswer.provenance.model/promptVersion` and `AnalyticsQueryRecord.model/promptVersion` (optional) in
`be/ai/shared/agent-platform.ts`; `order` in `analyticsPlanSchema` (`schemas.ts`). The two `analytics_queries` columns
are added by `answers.ts` on start when missing.

V1 tests that encoded a changed behaviour: only the proposal test's `promptVersion: "metadata-v1"` (now the exported
constant).

## Testing

```sh
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform/analytics
```

The live suite reads the clinic demo database (`demo/sql-agent/setup-sqlserver.sh`) with the **reader login only** and
never writes. It checks the connection, profiles the views (no doctor names or patient codes in any profile), proposes
and accepts a catalog, publishes the reviewed `clinic.testkit.ts` catalog, and asks golden questions in English and
Arabic, comparing each answer with hand-written SQL: visits per clinic (1,899 / 1,519 / 1,497 / 1,085), top department
by paid revenue (Dentistry 32,441.29), the no-show rate (664 of 6,000), visits this month, this year, in 2025, since a
date, in the last 30 days, average wait by department, cancelled visits in Irbid last month, the clinic with the lowest
no-show rate (every clinic tied at the lowest rate is named), Monday weeks against `SET DATEFIRST 1; DATETRUNC(week, …)`, a catalog fenced to one clinic (1,899, and a
profile of 1,899 rows), follow-ups and refusals. With `OMB_TEST_OLLAMA` it also proposes with the local model and plans
one question with it.

```sh
OMB_TEST_CLINIC_MSSQL='{"host":"127.0.0.1","port":51433,"database":"ClinicDemo","readerUser":"clinic_reader","readerPassword":"<CLINIC_SQLSERVER_READER_PASSWORD>"}' \
OMB_TEST_OLLAMA='{"url":"http://127.0.0.1:11434","model":"qwen2.5:7b-instruct"}' \
npx vitest run --config fe/desktop/vite.config.ts --root . be/ai/server/agent-platform/analytics/analytics.integration.test.ts
```

`OMB_TEST_REPORT=<file>` also writes the golden table (question, expected, actual) to that file.

## Known limits

- One view per question; no joins. Keys and a view's sources are recorded where the login can see them, and a
  relationship can be approved in the semantic registry, but no metric joins two views yet.
- A ranking reads its limit plus 10 rows to find ties (the guard refuses `TOP … WITH TIES`); ties beyond that are cut.
- Any four-digit number from 1900 to 2099 is read as a year.
- Series bucket the stored value: a column stored in UTC groups by UTC days.
- Arabic stemming is light: broken plurals and irregular forms need synonyms; questions that mix two languages are
  answered in the language with more words.
- Number words in English go up to twelve; Arabic counts must be digits, except duals (يومين، أسبوعين، شهرين، سنتين).
- `this year`, `this month` and `this quarter` are whole calendar periods, so future-dated rows inside them count.
- Profiling's tenant check knows only `tenant` and `workspace` column names; any other tenant column needs a row filter
  set by a person before the first profile (the profile route does not yet forward `rowFilter`).

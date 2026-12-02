# Slice 3d: routine schedules and due dates, checked in shadow (libraries `schedule`, `due`)

Specification from the read-only discovery of 2026-11-24 (Agent 1). Line numbers as of commit 3689508d; croner lines
are lines of croner 10.0.1's dist reformatted by esbuild.

## Verdict

- Port croner 10.0.1 (package.json:102) line for line; do NOT use croniter (plan section 4 and 6.3 suggest it): croner
  takes the later instant for a repeated wall time in zones whose fall-back is not one hour (its fromTZ probes exactly
  one hour earlier), and its parser's quirks reach users as error messages.
- Time zones must match Node's ICU (Node 24.22.3: ICU 79.1, tz 2026e). Python reads the system tzdata (2026f on this
  Mac) and no `tzdata` package is installed; the two differ today for America/Havana (`0 9 * * *` on 2026-11-24: 14:00Z
  in Node, 13:00Z in Python) and for 7 other zones in some years. Lead's decision (DECISIONS.md): Node writes the zone
  rules Python uses (a generated `core/jszones.py`, as `core/jsunicode.py` is written), so no tz package is downloaded
  and both runtimes use the same data.
- Split: **3d-1** zones and local-time schedules (once, daily, interval, limit reset, `cleanSchedule`, due); **3d-2**
  cron (croner port, `cron_schedule`, the cron branch and the preview).

## In scope

- `be/ai/shared/routine-schedule.ts` (renderer-bundled: never import the shadow there): `cronCalculator` (13-41),
  `calculationDate` (43-47), `futureRuns` (49-72: over-request doubling up to count+1440, strictly increasing),
  `normalizeCronSchedule` (75-79, defaults `after = Date.now()`), `nextCronRuns` (84-88, count 1..1000).
- croner: toTZ `g()` (27-39, Intl formatToParts, hour 24 -> 0), fromTZ `k()` (16-26: 1-hour probe, `max(o,l)` for a
  gap), `CronPattern` (43-232: 5-part forces seconds "0"; star flags set BEFORE `?` becomes `*`; nth, `L`, `W`; numeric
  step prefixes refused; names), `CronDate` (233-467: non-leap day table in `apply`; `recurse` stops at year 3000;
  must become a loop in Python: `0 9 30 2 *` recurses 2,921 deep), `_enumerateRuns` (533-542, the cursor is the
  previous wall-clock CronDate).
- `be/ai/server/routine-schedules.ts`: `cleanDays`, `cloneSchedule`, interval cleaners, `RoutineScheduleError` (400),
  `parseSchedule` (113-158: `Number(at)`, `String(time ?? "")`), `cleanSchedule`, `loadSchedule`, `nextOccurrence`
  (173-199; daily uses local `setDate`/`setHours`/`getDay`), `mergeScheduleUpdate` (`Object.hasOwn`),
  `limitResetOccurrence`.
- `be/ai/server/routine-intervals.ts` (all; local `getDay`/`getHours`; `Math.floor` of a float division) and
  `be/ai/server/routine-due.ts` (all; `activeMs` routine-waits.ts:60-62; `AFTER_RESET_MS`, `runsOnce`
  shared/limit-reset.ts).
- Out of scope: the RoutineManager catch-up and missed-run state (Slice 7), timers, `time-zone.ts` persistence, and
  display text (ICU/CLDR formatting).

## Hazards

- H1 tz version: Python reads only the Node-written zone rules; the handshake carries `process.versions.tz`.
- H2 croner's fold and gap resolution: port `k()` literally (Lord_Howe `45 1 * * *` -> 15:15Z, Troll 2-hour fold).
- H3 local-time schedules: ES `UTC(t)` = zoneinfo `fold=0`; the zone comes from the wire (Node changes `TZ` at run
  time), never Python's own.
- H4 zone names: Intl accepts names case-insensitively and 14 names tzdata lacks (SystemV/*, US/Pacific-New); rejects
  Factory, right/..., posix/..., Etc/Unknown. Use a Node-generated acceptance table.
- H5 croner quirks (test each): `0 9 1 * ?` and `0 9 ? * 1` run every day; `MON#` is every Monday; `1#1#2` works;
  `sunday` -> "0day" refused; `5/10` refused; `0-7/2`, `MON-sun`, `5L` work; `L` alone in weekday errors; year limit 3000.
- H6 domain: Python datetime covers years 1..9999; `Date.UTC` maps 0..99 to 19xx; answer outside 1971..2999 as
  skipped "domain"; cron `after` at or past 3000-01-02Z gives [].
- H7 interval floor: `math.floor((after - anchor) / interval_ms)`, not `//`.
- H8 JS values: `Number(at)` ("1e100", "0x10", [5], true, null, {}), `String(time)` (["09:00"] passes), [] truthy,
  `??` vs `or`, `endsAt: null` counts as a restriction, UTF-16 limits, default `.sort()`.
- H9 privacy: the `due` shadow sends projected fields only (never prompts).
- H10 cost: gate with `shadowing()`; startup loads every routine.

## Wire format

- `schedule`: `nextOccurrence` `{fn, schedule, after, zone}` -> `number|null`; `cleanSchedule` `{fn, value, after,
  zone}` -> `{schedule}` or `{error}`; `latestIntervalOccurrence`; optional `nextCronRuns` preview. `zone` =
  `Intl.DateTimeFormat().resolvedOptions().timeZone` read during the call.
- `due`: `{fn, now, horizonMs?, checksFrom?, routines:[{enabled, nextRunAt, wakeAt?, checkedAt?, checks?: length,
  skip?}], runs:[{status, retryAt?, startedAt?, timeoutMinutes?, waitedMs?, askedSince?}]}`; `skip` is the recorded
  result of the real callback. Hook points routines.ts:427, 429, 430, 935 and host/warm-summary-host.ts:142.
- Node skips (and counts) inputs with an own key whose value is undefined. The app may answer `skipped: "zone" |
  "domain" | "cron"`, counted as skipped by the client.

## Python modules

`core/jszones.py` (generated by `tests/fixtures/gen-jszones.mjs`: Node's tz version, accepted names by lower case,
ICU-only names, and the zone rules), `core/jstime.py` (JS Date on those rules: `date_utc`, `local_fields`,
`local_to_utc`, `set_date`, `set_hours`, `intl_parts`; built as EPOCH + timedelta), jscompat `js_parse_int`,
`js_is_integer`, `js_is_safe_integer`; `routines/croner.py`, `routines/cron_schedule.py`, `routines/intervals.py`,
`routines/schedules.py`, `routines/due.py`; `shadow.py` `compare_schedule`, `compare_due`; `sidecar.py` `tz`.

## Tests and acceptance

Zone parity: every shared zone's transitions 1970-2100 and 200k random (zone, instant) local fields; the acceptance
table equals what Node writes. Cron: at least 100k cases from a grammar over croner's syntax (valid and invalid) across
New York, London, Lord_Howe, Troll, Kathmandu, Riyadh, Kolkata, Santiago, Beirut, Casablanca, Dublin, Chatham,
St_Johns, Apia, Kiritimati, Tehran, Havana, UTC, Etc/GMT+12 and 30 more, cursors around every DST transition
2024-2030, counts 1/3/1000 and invalid counts; compare epoch-ms lists or error messages byte for byte. Schedules: at
least 100k cases with error messages byte for byte. Due: at least 20k cases. Deliberate bugs (at least): fold=0 for
`k()`; no over-request; `?` replaced first; year limit 3001; leap-aware day table; strict parseInt; numeric step
prefixes accepted; case-sensitive zone lookup; `#` defaulting to 1; a 30-minute probe; `//` for the interval floor;
[] read as falsy. Contract: the real server with `OMB_PYTHON_SHADOW=schedule,due` and `TZ` set; identical answers; at
least 500 compared, 0 differed; no content logged. Existing vitest (routine-schedule.test.ts, routine-due.test.ts,
routine-once-range.test.ts, routines.test.ts, time-zone.test.ts) unchanged.

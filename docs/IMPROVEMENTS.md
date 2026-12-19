# Improvement backlog

Anything the stability sweep finds that is **not a defect** lands here instead of
in a commit: format variants we have not decided to support, duplicated logic,
performance wins, and API/UI surfaces that need a decision before code changes.

Rules for the file:

- One entry per idea, in the section it belongs to, newest first.
- Each entry says **what** is wrong, **evidence** (the command/output that shows
  it), and **why it is not fixed yet** (a decision is needed, it is not
  user-visible, or it is a larger change than a sweep should land unattended).
- Fixing an entry: implement it with a test, delete the entry in the same commit.
- A defect (wrong verdict, crash, silent empty result, contradiction with the
  docs) never belongs here — it gets fixed and pushed on the branch.

Last updated by the 10-minute sweep; keep the headings stable so appends merge.

## Semantics that need a decision

### IMP-51 · The export routes drop the unsupported-member report a batch payload carries

`/api/export/json` and `/api/export/csv` in `mode: "batch"` return the rows
of the supported members only and carry no signal that a member was skipped,
while `/api/analyze/batch`, `/api/filter/batch` and `/api/raw-events/batch` of
the same input report `summary.failedFiles`, `unsupportedSources` and a
`warnings` line. A saved CSV/JSON is therefore indistinguishable from the
export of a batch that never contained the file.

Evidence: `POST /api/export/json {mode:"batch", input:[author_aemerror.log,
batch_unsupported_notes.log]}` → a bare array of 2 rows (`keys ["0","1"]`);
`/api/analyze/batch` for the same input → `summary.failedFiles 1`,
`warnings ["batch_unsupported_notes.log: Unknown log format: only 1 of 6 …"]`.
`/api/export/csv` answers 3 lines (header + 2 rows).

Deferred: a CSV column would have to repeat the reason on every row, a JSON
envelope (`{rows, warnings}`) breaks the array shape every export consumer and
e2e test reads, and refusing the whole export contradicts "a partially
unsupported batch still returns the rows it understood" (LOG-TYPES §6). Which
channel carries the warning is a contract decision.

### IMP-48 · A batch of one supported format plus an unsupported member is labelled `mixed`

Now that an unsupported member contributes no rows (sweep #69), the batch log
type still counts it as a *source type*: `inferBatchLogType()` and the
`contexts` scan in `finalizeBatchPayload()` both read it, so a batch of one
access log and one unsupported `notes.log` answers `batchLogType: 'mixed'`,
publishes the mixed `filterOptions` shape and opens the dashboard's mixed panel,
while every analysed row is access.

Evidence: `analyzeLogBatch([author_aemaccess.log, plain_text.log])` →
`batchLogType: 'mixed'`, `summary.byType.unknown {files: 1, events: 0}`,
`summary.totalEvents` = the access rows only. A batch where *only* the
unsupported members remain (sweep #70: `getLogBatchPage([batch_unsupported_notes.log,
plain_text.log])`) labels itself `batchLogType: 'unknown'`, which is not a
registry log type — the same "formats on disk" reading taken to its end.

Deferred: `batchLogType` is computed in two places (`inferBatchLogType()` from
the sources for the filter/page routes, the context scan for `/api/analyze/
batch`), so excluding `unknown` has to change both together or the two routes
publish different `filterOptions` for the same batch. Whether a label describes
"formats present on disk" or "formats that contributed rows" is a contract
decision, and the dashboard keys its whole panel off the label.

### IMP-47 · `httpMethod`/`requestPath` filter the single-file error view and not the batch

`buildEntryFilter` compares `entry.httpMethod` (case-insensitively) and
`entry.requestPath` (substring, case-insensitively), and both
`/api/filter`/`/api/raw-events` forward them, but `buildBatchFiltersFromBody()`
does not carry either key into `filters` and `buildBatchEventMatcher` has no
branch for them. A batch selection therefore answers every row with
`success:true` for the same request the single-file view filters.

Evidence: `POST /api/raw-events {filePath: tests/fixtures/author_aemerror.log,
httpMethod: "GET"}` → `total 0` (no row carries the field) while
`POST /api/raw-events/batch {input: [author_aemerror.log, aemerror_iso_offset.log],
httpMethod: "GET"}` → `total 5`, the whole batch. `grep -n "httpMethod"
src/services/errorLogService.js` shows the single-file predicate
(`tests/unit/errorLogService.test.js:137` pins it).

Deferred: neither key is in the batch vocabulary LOG-TYPES §6 lists, and the
filterOptions payload never advertises an HTTP-method chip for error rows, so
whether a batch should grow the predicates (it would have to carry `httpMethod`
on the correlation event first) or the routes should reject the keys is a
contract decision.

### IMP-46 · `/api/analyze/batch` accepts the whole filter vocabulary and applies only `advancedRules`

`analyzeBatch()` builds its matcher with `buildBatchEventMatcher({ advancedRules:
filters.advancedRules || [] })`, so every other key the route reads out of
`body.filters` — `level`, `logger`, `search`, the numeric and date bounds — is
accepted and ignored: the summary describes all rows while `success` is true.
The dashboard only sends `advancedRules` here, so nothing on screen is wrong, but
the route's contract is wider than its behaviour.

Evidence: `POST /api/analyze/batch {input: [author_aemerror.log,
aemerror_iso_offset.log], filters: {level: "ERROR"}}` → `summary.totalEvents 5`
(same as no filters), while `POST /api/filter/batch` with the same input and
filter → `totalEvents 3`.

Deferred: deciding whether `/api/analyze/batch` becomes a third filtered view or
rejects the keys it does not apply is a contract decision, and the unfiltered
reference payload (IMP-43, IMP-27) is currently defined by exactly this
behaviour.

### IMP-42 · A dispatcher batch summary publishes none of the dispatcher aggregates

`/api/analyze/batch` of a dispatcher log answers `totalRequests`, `totalErrors`,
`totalWarnings` and the generic timeline, but not the fields
`analyzeDispatcherLog()` publishes for the same rows: `allowedRequests`,
`blockedRequests`, `cacheHits`, `cacheMisses`, `cacheRevalidates`,
`cacheHitRatio`, `avgResponseTime` and `slowRequests` (the batch tracker drops
latency and never sums the ALLOW/BLOCK/cache counters). `/api/filter/batch` and
`/api/raw-events/batch` answer the same reduced shape, so the single-file
dispatcher panel is the only view that shows filter-rule decisions and dispatcher
latency.

Evidence: `analyzeResolvedLogFile('tests/fixtures/dispatcher_aemdispatcher.log')`
→ `summary {totalEvents:4,totalRequests:1,totalErrors:1,allowedRequests:1,
blockedRequests:1,cacheHits:1,cacheMisses:0,cacheHitRatio:100,avgResponseTime:12,
slowRequests:0}`; `analyzeBatch([same])` → `summary {totalFiles:1,totalEvents:4,
totalErrors:1,totalWarnings:0,totalRequests:1,uniqueErrors:1,…}` with none of the
dispatcher keys. Note the dispatcher slow threshold is 500 ms in
`dispatcherLogService.js` while the shared HTTP trackers use 1000 ms.

Deferred: the batch summary is one generic object shared by every type; adding a
dispatcher-shaped summary means deciding whether the batch payload grows
per-type summary objects (like `filterOptions`) or one union of optional keys.
The dashboard batch panel does not render these fields today, so nothing on
screen is wrong.

### IMP-41 · A mixed file's batch payload counts it as one file in every format bucket

`/api/analyze/batch` (and now the single-file mixed payload, which reuses the batch
shape) expands a mixed file into one context per format, so `finalizeBatchPayload()`
increments `summary.byType[type].files` once per format: one file with six formats
reports `totalFiles: 1` but `sum(byType.files) === 6`, and `sources` holds six
entries whose `fileName` is the same file. A batch of two mixed files lists each
name six times in the source table.

Evidence: `analyzeBatch(['tests/fixtures/mixed_formats.log'])` →
`summary.totalFiles 1`, `byType` six buckets each `{files: 1, events: 1}`,
`sources.length 6` (request, access, cdn, dispatcher, error, httpderror), all
`fileName: "mixed_formats.log"`.

Deferred: `files` currently means "files containing this type", which is honest per
bucket but breaks the sum-equals-`totalFiles` invariant the batch summary was
written to keep, and the source table has no per-file grouping. Deciding whether
the mixed view groups by file (one `sources` row, a per-format column) or keeps one
row per format is the same decision IMP-38 and IMP-39 wait on.

### IMP-38 · The dashboard has no mixed-format view

A mixed file now analyses per record and the CLI prints a per-format summary, but
`public/app.js:handleAnalysisComplete()` only knows the six single types: with
`logType: 'mixed'` the filter panel falls back to the error panel and no table is
rendered, so the dashboard shows the warning toast and an empty workspace.

Evidence: upload `tests/fixtures/mixed_formats.log` → payload has
`mixedFile: true`, six `byType` buckets, and the single-file renderer draws none
of them.

Deferred: needs a per-format summary view (reuse the batch renderer's table with
`sources` as rows), which is UI work rather than parser work.

### IMP-39 · `/api/filter` and `/api/raw-events` still assume one format per file

Those routes build their stream with `detectLogTypeAndCreateStream()`, which picks
the single best-scoring parser, so on `mixed_formats.log` a `logType=error` filter
shows only the error record while the analysis payload counts all six records.

The same missing row list reaches the bundle payload: a member that analyses as
mixed contributes `rows` (its record count) but nothing to `results`, so a bundle
whose only member is `mixed_formats.log` reports `files[0].rows = 6` and
`results.length = 0` — CSV/JSON export of that bundle silently drops the file.

Evidence: `/api/analyze` on the fixture returns 6 records across six formats; the
filter/raw-events views return the majority type only; analyse a ZIP holding just
that fixture and the bundle payload's `results` is empty.

Deferred: needs one row shape for a mixed payload (which field carries the raw
line, which type label), which is the decision IMP-38 waits on too.

### IMP-37 · Record shapes the parsers reject (documented, not yet supported)

Six plausible shapes match no pattern. Each is rejected loudly, not half-parsed,
and each needs a decision before it gets code: unpadded `d.M.yyyy` AEM stamps
(`5.4.2026 00:00:00.000 …`), an access line with no `%b` bytes column
(`"GET /a HTTP/1.1" 200`), a request line with no `HTTP/x`
(`… [1] -> GET /a`), a single-digit CLF day (`[5/Mar/2026:…]`), a vhost before
the client slot, and a referrer without a user-agent.

Evidence: `tests/unit/formatEdgeCases.test.js` — "shapes we reject on purpose"
asserts `supported:false` plus the reason for the first four; the vhost and
referrer cases are in IMP-02. Matrix: `docs/LOG-FORMAT-COVERAGE.md`.

Deferred: AEM writes the padded form and Cloud Manager always emits `HTTP/x` and
`%b`, so no capture justifies widening the patterns; a lenient access pattern
also changes detection scoring for every file.

### IMP-34 · The CLI prints a fabricated `0 ms` for CDN TTFB/TTLB when no row carries timing

`src/index.js` prints `Avg TTFB:       ${payload.summary.avgTtfb} ms` and the
same for TTLB without the `formatLatency` helper the access/request branches use
(`src/index.js:122` defines it precisely for this: "Printing 'null ms' (or a
fabricated 0) would claim a measurement that never happened"). `analyzeCDNLog`
sets both averages to `0` when the timing arrays are empty, so a JSON export
with no `ttfb`/`ttlb` keys reports a measured zero latency. Issue #21 accepted
"0 (or `n/a`)" and the unit suite pins `0` for the API, so the API side is
settled; what is undecided is the CLI, which currently contradicts the
access/request wording (`n/a`).

Evidence: `tests/fixtures/cdn_2026-03-29.log` has no `ttfb`/`ttlb` key on either
row, and `node src/index.js tests/fixtures/cdn_2026-03-29.log` prints
`Avg TTFB:       0 ms` / `Avg TTLB:       0 ms`; the same CLI on
`publish_httpdaccess_empty_request.log` (also untimed) prints
`Avg Response Time: n/a`.

Deferred: the API value is pinned by `tests/unit/aggregateGuards.test.js`
(issue #21 decision), so the CLI cannot just print `n/a` off the summary alone;
either the summary carries a `timed` flag or the CLI formats `0` from a missing
timing sample differently from a real `0 ms`. A display decision, not a wrong
row.

### IMP-32 · `/api/filter`'s CDN summary drops the hit-ratio aggregates `/api/analyze` and the batch summary publish

The CDN branch of `/api/filter` (`src/routes/filter.js:221-267`) answers with
`summary: { totalRequests }` only. The single-file analysis of the same file
(`analyzeCDNLog`) returns `avgTtfb`, `avgTtlb`, `cacheHitRatio`, `cacheHits` and
`cacheMisses`, and the batch summary publishes `cacheHits`/`cacheMisses`/
`cacheHitRatio` for the same rows, so the filtered view is the one shape in the
family without them.

Evidence: `POST /api/analyze {filePath: tests/fixtures/cdn_2026-03-29.log}` →
`{"totalRequests":2,"avgTtfb":0,"avgTtlb":0,"cacheHitRatio":"50.0","cacheHits":1,"cacheMisses":1}`;
`POST /api/filter {filePath: same, filters:{}}` → `{"totalRequests":2}`;
`POST /api/filter/batch {input:[cdn_2026-03-29.log, batch_cache_alias_cdn.log]}`
→ `{"totalFiles":2,…,"cacheHits":2,"cacheMisses":2,"cacheHitRatio":"50.0"}`.
The `/api/analyze/batch` half is missing too: `analyzeBatch([cdn_2026-03-29.log,
batch_cache_alias_cdn.log])` answers `{"totalFiles":2,"totalEvents":4,
"totalRequests":4,…}` with no `cacheHits`/`cacheMisses`/`cacheHitRatio` and no
`avgTtfb`/`avgTtlb`, while the single-file CDN summary carries them — so the
"batch summary" the entry calls the reference does not actually publish the
aggregates on the analyze route either.

Deferred: nothing in the dashboard reads the filtered CDN summary today —
`cacheMisses` is read only from `currentAnalysisSummary` (`public/app.js:4635`),
the `/api/analyze` payload — so no number is wrong on screen. Publishing them
needs a semantics decision first: is a filtered `cacheHitRatio` a percentage of
the filtered rows (what the batch does) or of the file? Add the keys when that
is settled, not before.

### IMP-31 · The single-file export serialises one page of events, not the filtered set

The export handlers post `events: rawEventsData` (`public/app.js:4558`, `4568`,
`4581`, `4652-4654`), and `rawEventsData` is reassigned from `data.events` of the
last `/api/raw-events*` page (`4942`, `5091`) at `rawEventsPerPage`. Batch mode
is different: it re-runs the filter server-side through
`buildBatchFiltersFromBody()` + `collectBatchAnalysisEvents()` in
`routes/export.js`, so only the single-file path exports a snapshot.

Evidence: on a 55 MB access log, `POST /api/raw-events {filePath}` →
`total=355000, perPage=50, events.length=50`, and `POST /api/export/csv
{events:<that page>}` → 50 data rows — the body the dashboard builds.

Deferred: it is a missing capability, not a wrong verdict on a row — the CSV
faithfully exports what it is handed, and the table header still shows the full
total. Fixing it means giving the export a single-file mode that re-streams the
file with the same filters (the batch path already proves the shape), or
labelling the buttons "current page". Which of the two is a product decision.

### IMP-30 · A batch `search` matches the log type name, so `error` selects every row of an error log

`buildSearchText()` joins `event.logType` into the text every batch search term
is matched against. The single-file filters search content only, and no row
displays the log type as searchable text on its own, so a term as common as the
type name selects the whole batch table and the whole CSV while the table above
it returns nothing. The type is already a filter of its own (`logType`), so
matching it in free text makes a search word act as "select all".

Evidence: on `tests/fixtures/request_search_fields_access.log`,
`search: "access"` returns 0 rows from `/api/raw-events` and 3 (all) from
`/api/raw-events/batch`; on `cdn_2026-03-29.log`, `search: "cdn"` returns 0 and
2; on `author_aemerror.log`, `search: "error"` returns 0 and 2; on
`httpd_error_search_fields.log`, `search: "error"` returns 1 and 2 (the second
row matches only through the `httpderror` type name).

Deferred: dropping `logType` from `buildSearchText()` changes a documented
batch behaviour (`LOG-TYPES.md` §6 calls the batch search "log content only",
which the type name is not), while keeping it means the two views can never
agree for that class of term — a vocabulary decision, not an unattended fix.
IMP-29 tracks the field lists that make it possible.

### IMP-26 · `search` is a regex on the single-file routes and a literal substring on every batch route

The single-file error, dispatcher and httpderror filters compile `search` with
`new RegExp(value, 'i')` (and reject it when it does not compile), while
`buildBatchEventMatcher` lowercases the term and calls `includes()`. A literal
term that happens to be an invalid regex — a method signature, `read(`, `[` —
is therefore rejected by the table and matched by the batch table and the CSV.
The request/access and CDN single-file filters now also compare literally
(`buildRequestFilter`, `buildCDNFilter`), so they sit on the batch side of the
split even though `/api/filter` still validates their `search` as a regex.

Evidence:
`POST /api/raw-events {filePath: tests/fixtures/author_aemerror.log, logType:"error", search:"read("}`
→ `{success:false, error:"Invalid regex: Invalid regular expression: /read(/i: Unterminated group"}`,
and `/api/filter {filePath, filters:{search:"read("}}` rejects it the same way,
while
`POST /api/raw-events/batch {input:[author_aemerror.log, aemerror_iso_offset.log], search:"read("}`
→ `total` 1 and `POST /api/export/csv {mode:"batch", …search:"read("}` → 1 data row.

Deferred: two honest behaviours meet, so this needs a vocabulary decision —
either both sides are literal (`buildDispatcherFilter`/`buildHttpdErrorFilter`
already fall back to `includes()` after `isSafeRegex`), or the batch matcher
compiles a regex too and its exports start rejecting the same input.

### IMP-27 · `/api/filter/batch` publishes level counts for the filtered rows, `/api/raw-events/batch` for the level-agnostic ones

`analyzeMergedErrorFiltersFromBatch` counts levels inside the already-level-filtered
loop, so the batch filter endpoint answers with the selected level's distribution,
while `getLogBatchPage` re-streams without the level (sweep #53) and answers with
the base one. LOG-TYPES says "the batch page reports `levelCounts` for the
level-agnostic filter set", which now holds for only one of the two batch routes.

Evidence: for the same files and filter,
`POST /api/filter/batch {input:[author_aemerror.log, aemerror_iso_offset.log], filters:{level:"ERROR"}}`
→ `levelCounts {"ALL":3,"ERROR":3,"WARN":0,…}`, while
`POST /api/raw-events/batch` with the same `filters` → `{"ALL":5,"ERROR":3,"WARN":2,…}`.

Deferred: no visible breakage today — the dashboard reads the filter payload's
counts once at `setupBatchFilters` (before any level is selected) and every later
level change goes through `/api/raw-events/batch` — so the fix is a contract
decision: compute base counts in the filter path too, or stop publishing
`levelCounts` from `/api/filter/batch` and narrow the LOG-TYPES sentence.

### IMP-28 · A batch cannot match text that exists only in the raw line (`pid`/`tid`)

`normalizeCorrelationEvent` drops `pid`, `tid` and `rawLine`, so the batch search
text has nothing to compare against for Apache error rows: the single-file
httpderror filter searches `entry.rawLine`, and the batch event never carries it.

Evidence: `POST /api/raw-events {filePath: tests/fixtures/httpd_error_search_fields.log, logType:"httpderror", search:"pid 1"}`
→ `total` 2 and `search:"140293638175624"` → 1, while the same searches on
`/api/raw-events/batch {input:[httpd_error_search_fields.log, apache_error.log]}`
→ 0 rows with `success:true`.

Deferred: retaining `rawLine` (or `pid`/`tid`) on every correlation event is a
payload-size decision, not a matcher fix — a mixed batch of 50k rows would carry
the whole line twice. `pod` had the same shape and is fixed (sweep #54) because
the event already carried it.

### IMP-24 · `levelCounts` is an error-log vocabulary, yet every batch type publishes it

`createEmptyMergedErrorStats()` seeds `levelCounts` with ALL/ERROR/WARN/INFO/DEBUG
and `collectMergedErrorStats()` only increments a bucket when the uppercased
severity is one of those keys, while `ALL` counts every matched row. A
dispatcher/httpderror batch therefore reports an `ALL` larger than the sum of its
buckets, and rows at `notice`/`crit`/`emerg` appear in no tab at all. The
dashboard renders the tabs only for `error`/`mixed`, so nothing user-visible is
broken today, but the payload is not a partition of its own total.

Evidence: `POST /api/raw-events/batch {input: dispatcher_httpderror.log +
apache_error.log}` → `levelCounts {"ALL":4,"ERROR":2,"WARN":0,"INFO":0,"DEBUG":0}`
for 4 rows, two of which are `[mpm_worker:notice]` / `[core:notice]`.

Deferred: decide whether the payload keeps the error-log vocabulary (then
non-error severities need an `OTHER` bucket so `ALL` sums), or publishes
`levelCounts` only for `error`/`mixed` batches as the UI already assumes.

### IMP-25 · A mixed batch does not publish the per-type `levels` bucket

`buildFilterOptionsFromStats()` returns `levels` for a single-type dispatcher and
httpderror batch, but `filterOptions.dispatcher` / `.httpderror` omit it for a
mixed batch, and `finalizeTypeStats()` never lifts `levels` to the top level.
`collectTypeStats()` builds the bucket and the matcher honours `level`, so the
information is there but not advertised — a mixed batch cannot offer a level chip
for its dispatcher or Apache rows.

Evidence: `POST /api/filter/batch {input: dispatcher_aemdispatcher.log +
dispatcher_httpderror.log + author_aemaccess.log + cdn_2026-03-29.log}` →
`filterOptions.dispatcher` keys `filterActions,farms,renderers,cacheStatuses`;
`filterOptions.httpderror` keys `modules,errorCodes,clientIps`; the dispatcher
files alone publish `levels:["ERROR","INFO"]`.

Deferred: needs a client-shape decision — the two dialects spell levels
differently (dispatcher `ERROR`/`INFO`, Apache `error`/`notice`), so a mixed
panel needs either per-tab selects or one normalised vocabulary. The same tab
gap hides the other published buckets: the mixed panel (`#mixedFilters`) has
only Error/Request/CDN sections, so `filterOptions.dispatcher` and
`.httpderror` chips have no control at all — the buckets are computed and
served, the panel just cannot show them.

### IMP-21 · `/api/analyze/batch` accepts `filters` but the matcher only reads `advancedRules`

`analyzeBatch()` builds its matcher as `buildBatchEventMatcher({ advancedRules })`,
so every other key a caller posts — `cache`, `status`, `method`, `level`,
`from`/`to` — is dropped and the response reports `success:true` with the
unfiltered totals. The route also calls `assertParsableDateBounds(body)`, i.e. it
validates date bounds it then never applies.

Evidence: `POST /api/analyze/batch {"input":[cdn_2026-03-29.log,batch_cache_alias_cdn.log],"filters":{"cache":"MISS"}}`
→ `summary.totalEvents` 4 (identical to no filter), while `/api/filter/batch` with
the same filter returns 2.

Deferred: needs a decision — is `/api/analyze/batch` deliberately unfiltered
(the dashboard applies filters through `/api/filter/batch`), or should it build
its filters with `buildBatchFiltersFromBody()` like every other batch route? If
unfiltered, the `filters` parameter and the bound validation should go.

### IMP-22 · `severity` filters the dispatcher/httpderror branches and the batch matcher, not single-file error logs

The dispatcher and httpderror branches of `/api/raw-events` map
`level || severity`, and `buildBatchEventMatcher` reads `filters.level ||
filters.severity`. For an AEM error log the single-file routes read only
`level`: `buildEntryFilter` and `extractPageWithBaseCounts` never look at
`severity`, so a `severity` selection returns every row with `success:true`.

Evidence: `POST /api/raw-events {filePath: tests/fixtures/author_aemerror.log, severity:"WARN"}`
→ `total` 2 (all rows) while `level:"WARN"` → 1; `/api/filter` with
`filters.severity:"WARN"` also returns 2 rows.

Deferred: `severity` is a level synonym in the batch vocabulary but is not
published in LOG-TYPES §6 for the single-file views. Decide whether it is an
alias of `level` everywhere (then normalise it with the other aliases, once) or
drop it from `buildBatchFiltersFromBody`'s accepted keys.

### IMP-01 · Bare numeric access durations are milliseconds, but the comment says `%D`

`normalizeAccessDuration()` returns a bare integer unchanged (ms) while the
function comment claims Apache's `%D` is microseconds, and `slowRequests` uses a
>1000 ms threshold. A `%D`-shaped log is therefore inflated 1000×, and every
request reads as slow.

Evidence: `parseAccessLine('… "-" "curl" 12345').responseTime === 12345`.

Deferred: both conventions appear in the wild; picking one changes the meaning
of every existing fixture and dashboard threshold. Needs a decision: bare = µs
(and require `ms`) or drop the `%D` claim from the comment.

### IMP-02 · LogFormat variants: referrer without user-agent, non-`[A-Z]` methods, vhost-prefixed records

`ACCESS_LINE_PATTERN` treats referrer and user-agent as an optional **pair** and
requires `[A-Z]+` for the method, so `"%r" %>s %b "%{Referer}i"` (common +
referrer) and a lowercase method token drop the whole record. It also fixes the
client slot to a single token chain with **no** leading vhost, so a record
written with `%v %h %l %u` — the default LogFormat when a vhost is prepended —
loses the client/ident/auth/timestamp alignment and the file scores 0.

Evidence: `parseAccessLine('10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 1234 "https://example.com/"')`
returns `null`; `"get /a HTTP/1.1"` likewise; and for
`'example.com:443 10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 1234 "-" "curl/7.1"'`
`scores: all zero` and `detectLogSignature` → `logType "unknown", supported
false` ("no supported parser matched any of the 2 sampled line(s). The file name
suggests \"access\", but its parser matched 0 lines").

Deferred: widening the pattern changes detection scoring for every file (a
lenient access pattern can outscore a stricter error/dispatcher parser). Decide
whether these are supported dialects, then add fixtures for them first; the
vhost prefix in particular needs a decision on whether the leading token is a
host (`%v`, drop it) or something else, because a greedy optional prefix would
also swallow a quoted X-Forwarded-For chain (IMP-03/IMP-04 share that slot).

### IMP-03 · A `-` client ident is kept as the client IP for plain Apache lines

The Cloud Manager branch normalises a `-` ident to `''`, the plain-APACHE branch
does not, so `clientIp === '-'` and `filterOptions.clientIps` offers `-` as a
chip.

Evidence: `parseAccessLine('- - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 10 "-" "curl" 20ms').clientIp === '-'`.

Deferred: harmless for analysis, but touching the shared client slot needs the
same fixtures as IMP-02.

### IMP-04 · Pre-rewrite AEM access shape (`<ts> [thread] <client> <method> …`) is unsupported

The dedicated pattern was removed in favour of the CLF-based one; a file in the
old shape now scores 0 and is reported unknown.

Evidence: `'29/Mar/2026:00:00:05 +0000 [qtp123-45] 10.0.0.7 GET /content/x HTTP/1.1 200 4321 23ms'`
matched the removed `AEM_ACCESS_PATTERN`, `parseAccessLine` now returns `null`.

Deferred: no real capture proves any 6.5 deployment writes it. Either re-add it
as a tertiary pattern with a captured sample, or state it as unsupported in
LOG-TYPES "unsupported shapes".

### IMP-05 · CDN single-file filter has no `clientIp` predicate

`buildCDNFilter` reads status/cache/country/pop/host/ttfb but not `clientIp`,
although the batch matcher publishes `clientIp` and CDN events can carry one.

Deferred: the CDN panel does not offer an IP filter, so nothing is visibly
broken; adding it invents semantics for a field the CDN dataset rarely has.

### IMP-06 · Batch matcher has no `renderer` branch

A dispatcher batch (and a mixed batch) publishes `filterOptions.renderers`, but
`buildBatchEventMatcher` has no `renderer` branch and `buildBatchFiltersFromBody`
does not forward it, so `POST /api/filter/batch {input: dispatcher logs,
renderer:"9"}` returns all 9 rows with `success:true` — a value no row carries.

Evidence (sweep #52): `POST /api/filter/batch {input: dispatcher_aemdispatcher.log
+ dispatcher_cm_cd.log, renderer:"9"}` → `summary.totalEvents` 9; only 6 rows
carry `renderer:"0"`.

Deferred: nothing in the UI offers a renderer filter and `buildDispatcherFilter`
(single-file `/api/filter`) does not read `renderer` either, so adding the batch
branch alone would invent a filter that only one route honours. Decide whether
renderers become a real filter dimension (batch matcher + single-file filter +
panel select) or stop being published as a chip. `module`/`errorCode` had the
same gap and are fixed (sweep #52), because both have panel controls and
single-file predicates.

### IMP-07 · Mixed batches merge two pod namespaces into `requestOptions().pods`

`aggregatedStats.pods` accumulates `tracker.pods` from `request`, `access` **and**
`error` sources, so a mixed batch can advertise an AEM instance id under the
request panel's Pod select.

Evidence: mixed `author_aemerror.log` + `author_aemrequest.log` → `filterOptions.request.pods`
contains the error pod.

Deferred: needs per-type bucket keying (see IMP-12) rather than a one-line matcher
change; no user report yet.

### IMP-08 · Cloud Manager `--days` accepts junk and negatives

`cloudmanager analyze --days abc` reaches `getDateRange()` and returns
`Invalid time value`; `--days -5` is passed through to the `aio` command.

Evidence: `node src/index.js cloudmanager analyze --programId 1 --environmentId 1 --service author --logName aemerror --outputDir /tmp --days abc`.

Deferred: CLI validation is a small, self-contained change, but the right
behaviour (clamp to 1, or reject with usage) is a product decision.

## Duplication and architecture

### IMP-49 · `/api/filter/batch` never publishes `correlation`, `/api/raw-events/batch` does

Both routes describe the same filtered batch and both forward `correlation`
through their response builders (`sendBatchFilterResponse`, `result.correlation`
passed straight to `res.json`), but only `getLogBatchPage()` computes it.
`analyzeLogBatchFilters()` returns no `correlation` key at all, so the filter
route answers `"correlation": null` for a mixed batch whose incidents the raw
events page reports.

Evidence: batch of `author_aemerror.log` + `dispatcher_aemdispatcher.log` +
`author_aemaccess.log`: `analyzeLogBatchFilters(input, {})` has no `correlation`
key (`'correlation' in result === false`), while `getLogBatchPage(input, {})`
returns `correlation.summary {totalEvents: 8, totalSources: 3, maxSeverity:
"ERROR"}` and 3 incidents for the same input and filters.

Deferred: the filter route's payload is assembled key by key in a second
response builder, and adding correlation means deciding whether the filtered
summary (rows after the filter) or the analysis (all rows) is the correlation
universe — `/api/raw-events/batch` correlates the filtered rows, so the decision
also settles whether the two routes' `totalEvents` and `correlation.summary`
must always agree.

### IMP-45 · `/api/filter` imports two filter builders that `errorLogService` does not export

`src/routes/filter.js` destructures `buildRequestFilter` and `buildCDNFilter` from
`../services/errorLogService`, but that module exports `buildEntryFilter` only —
the request and CDN builders live in `requestLogService`/`cdnLogService` and are
imported separately as `buildRequestFilterSvc`/`buildCDNFilterSvc`. The two
destructured names are therefore `undefined` and unused, so nothing fails today,
but the import line advertises a builder that does not exist there: a caller
reaching for the first name after reading that import gets
`buildRequestFilter is not a function`.

Evidence: `sed -n '570,600p' src/services/errorLogService.js` lists the exports —
`buildEntryFilter`, `countMatchingEntries`, …, no request/CDN builder;
`grep -n "buildRequestFilter\|buildCDNFilter" src/routes/filter.js`
→ the dead import plus the `…Svc` uses. Why not fixed yet: removing an unused
import is a cleanup with no behavioural difference, and the sweep only lands
defects.

### IMP-43 · The filtered batch summary publishes HTTP latency keys for a batch that has no HTTP rows

`finalizeTypeStats()` wraps the `mixed` branch's summary in `httpSummary()` without
asking whether any request/access record exists, so `/api/filter/batch` and
`/api/raw-events/batch` answer `avgResponseTime: null`, `p50/p95/p99ResponseTime:
null`, `slowRequests: 0` and `totalBytes: 0` for a batch of error + dispatcher
rows, while `/api/analyze/batch` of the same two files answers a summary without
those keys at all. The values are honest (no row carries a timing column), but
the two routes describe the same rows with different key sets, which is the shape
the dashboard has to special-case (IMP-24, IMP-25, IMP-35).

Evidence: `analyzeBatch(['tests/fixtures/dispatcher_aemdispatcher.log',
'tests/fixtures/dispatcher_httpderror.log'])` → `summary {totalFiles:2,
totalEvents:6,totalErrors:2,totalWarnings:0,totalRequests:1}`;
`analyzeLogBatchFilters([same])` → the same counts plus `avgResponseTime:null,
p50ResponseTime:null,p95ResponseTime:null,p99ResponseTime:null,slowRequests:0,
totalBytes:0`.

Deferred: the union of optional summary keys shared by every batch type is the
decision IMP-42 already waits on; adding or removing keys here while that is open
would move the divergence rather than close it.

### IMP-35 · Two httpderror summaries answer with different keys and level predicates

`httpdErrorLogService.analyzeHttpdErrorLogFromStream` publishes
`totalEntries/totalErrors/totalWarnings/totalNotices/totalInfo/totalDebug` plus
`uniqueErrorCodes/uniqueClients/uniqueModules` and a `levels` map, while
`batchAnalysisService.createSourceSummary` for the same file publishes only
`totalErrors/totalWarnings/totalRequests/totalEvents/uniqueErrors/uniqueWarnings`
— notices, info, debug and the code/module/client counts exist in one view and
not the other. The level predicates differ too: the single-file counter treats
`['warn','warning']` as a warning and `debug`/`traceN` as debug, the batch
tracker only `level === 'warn'`.

Evidence: `analyzeResolvedLogFile(tests/fixtures/apache_error_legacy_2_2.log)`
→ `{"totalEntries":4,"totalErrors":2,"totalWarnings":1,"totalNotices":1,…,
"uniqueClients":2}`, while `analyzeBatch([same], {})` → source summary
`{"totalErrors":2,"totalWarnings":1,"totalRequests":0,"uniqueErrors":2,
"uniqueWarnings":1,"totalEvents":4}`.

Deferred: Apache's own tokens are `warn` and lowercase only, so no shipped
format exposes the `warning`/`traceN` branches; the missing keys are a batch
summary shape decision (the dashboard's batch panel never renders notice
counts). Needs the per-type summary registry, not a sweep-sized patch.

### IMP-29 · Hand-maintained free-text field lists, one per service

`buildSearchText()` (batch), `buildRequestFilter()` (request/access),
`buildCDNFilter()` (CDN) and `buildEntryFilter()` (error) each join their own
list of fields for `search`, and the lists drifted: the batch searched `pod`
while the request filter searched `entry.url` only, and the CDN filter accepted
`search` and ignored it. Both were fixed by copying the batch's field set into
the other service (sweeps #55 and #56), i.e. by hand, a third time. Sweep #57
had to do it a fourth and fifth time for the `timestamp` (request, CDN, error)
and `instanceId` (error) the row renders. A fifth path (dispatcher) has no list
at all because it searches the raw line.

Evidence: `search: "x2m4q"` on `tests/fixtures/request_search_fields_access.log`
returned 0 rows from `/api/raw-events` and 1 from `/api/raw-events/batch`;
`search: "MISS"` on `cdn_2026-03-29.log` returned 2 (all rows) and 1;
`search: "2026"` on the same two fixtures returned 0 from `/api/raw-events` and
3 / 2 from the batch, and `search: "6slp7"` on `author_aemerror.log` returned 0
and 2.

Deferred: one `buildSearchText(logType, entry)` shared by every filter is a
refactor, not a defect. The live risk is that the next field added to a row (or
renamed in the parser) becomes searchable in one view and not the others —
which is the exact bug class the last three sweeps fixed one service at a time.
Still divergent today: the batch also searches `logType`, which no single-file
filter searches (see IMP-30).

### IMP-09 · The dashboard re-implements the hourly-key parser (broke CI once)

`public/app.js:setDateRangeBounds()` parsed timeline keys itself, assuming the
legacy shapes (`05.04.2026 00`, `29/Mar/2026:00`). When the API moved to the
canonical `YYYY-MM-DD HH` axis, the parser built `undefined-undefined-2026-04-05`
and seeded the date pickers with it; the server (correctly) rejected the bound
and three E2E files failed.

Evidence: CI run on `a4c74ca`, `tests/e2e/log-types.test.js` "Analysis failed:
Invalid from date".

Fixed minimally (canonical key first, refuse to seed unreadable keys) — the
improvement is to stop parsing keys at all: return `firstTimestamp`/`lastTimestamp`
(or `range: {from,to}`) on every analysis payload and let the UI trust it.

### IMP-10 · Two percentile implementations

`requestLogService` and `batchAnalysisService` each define nearest-rank
percentiles; `routes/filter.js` now carries a third inline copy. Extract one
helper (`utils/stats.js`) so the definition cannot drift again.

### IMP-11 · Four filter-alias normalisers

`routes/filter.js`, `routes/events.js` and `multiErrorAnalysisService` each map
`status/httpStatus`, `minTime/minResponseTime`, `cache/cacheStatus`,
`country/clientCountry` … themselves. The sweeps fixed the same alias drift three
times, one endpoint at a time. One shared normaliser would prevent the fourth.

The fourth is `buildBatchFiltersFromBody()` (sweep #50): it is a hand-maintained
allowlist of top-level body keys, so a filter the matcher and the chips already
support disappears unless somebody remembers to add it to the destructure.
Every batch-route fix so far has been that same edit — `minTime`/`maxTime`,
then `cacheStatus`, then `farm`/`filterAction`/`clientIp`:

Evidence: `POST /api/filter/batch {input: dispatcher_aemdispatcher.log +
dispatcher_cm_cd.log, farm:"publishfarm"}` → `summary.totalEvents` 9 (all rows)
while `filters:{farm}` → 6; same for `clientIp` on `/api/raw-events/batch` (5 vs
1) and for the CSV export (9 rows vs 6).

Known keys still outside the allowlist: the `ip` alias of `clientIp` that
`/api/raw-events` accepts. Normalising the body once, or deriving the key set
from the matcher, would stop the fifth instance.

They also disagree about precedence when a request carries both spellings of a
pair — the case `normalizeFilterAliases()` decided (`an explicitly supplied
canonical value (even an empty one) wins`) and the batch did not. Sweep #66:
`POST /api/filter {filters: {status: 500, httpStatus: 404}}` on
`batch_nested_alias_access.log` answers 1 request with `statuses {"500":1}`,
while `POST /api/export/csv {mode:"batch", input:[batch_nested_alias_access.log,
cdn_2026-03-29.log], status:500, httpStatus:404}` answers the two 404 rows
(`buildBatchFiltersFromBody` builds `status: httpStatus || status`) and the same
body with `filters:{status:500}, httpStatus:404` splits the same way. The
single-file routes are not even self-consistent: `/api/raw-events` reads
`status: httpStatus || status` and `country: clientCountry || country` in the
request and CDN branches but `cache: cacheStatus || cache` in the dispatcher
branch and `cache: cache || cacheStatus` in the CDN branch. The dashboard sends
each pair once (or both with the same value), so no user hits this today; the
decision — and the one normaliser that enforces it — is what is missing.

### IMP-12 · Aggregates are keyed globally, not per log type

`aggregatedStats` merges `methods`/`statuses`/`clientIps`/`pods` across types, so
`buildFilterOptionsFromStats` cannot tell which bucket belongs to which type
(root cause of IMP-06/IMP-07). Keying the buckets by `event.logType` first and
merging per section afterwards fixes both and makes `byType` self-consistent.

Evidence (sweep #53): a mixed batch of dispatcher + httpderror + access + cdn
publishes `filterOptions.access.clientIps` **and**
`filterOptions.httpderror.clientIps` as `["10.0.0.7","10.0.0.9"]` — the first IP
only exists in the access log, the second only in the httpderror log; selecting
`clientIp: "10.0.0.9"` under the access tab returns the httpderror row.

### IMP-13 · `analyzeRequestLog`'s work is repeated per view

`/api/analyze`, `/api/filter`, `/api/raw-events` and the batch routes each stream
and aggregate the same file independently; `analysisCache` only helps the
single-file summary path. A shared per-file parse cache (or one pass returning
several views) would cut repeated I/O on the dashboard's normal "analyze then
filter" flow.

### IMP-14 · `analyzeLogFileStream` computes progress from a line count over bytes

`percent = totalLines / fileSize * 100` (analyzer.js:320) mixes units. Exported
but unused in `src/`/`public/`, so it cannot mislead today; delete it or fix it
when something starts calling it.

## Performance

### IMP-50 · A batch page opens every source three times, and the multi-error page four

`getLogBatchPage()` runs `resolveBatchSources()` (one detection read per file),
then `countAndExtractBatchEntries()` (a full pass to page the rows), then
`collectBatchEvents()` (a second full pass to rebuild stats and correlation).
`/api/raw-events/multi-error` reaches the same shape through two services that
each re-detect and re-read: `countAndExtractMultiErrorEntries()` for the page and
`analyzeMergedErrorFilters()` for the level-agnostic counts.

Evidence: with `fs.createReadStream` counted, `getLogBatchPage()` over
`author_aemerror.log` + `dispatcher_aemdispatcher.log` + `author_aemaccess.log`
opens **9** read streams for 3 files (detect + page + collect); the same request
against `/api/raw-events/multi-error` (2 error files) opens **8** — 4 per file,
because `countAndExtractMultiErrorEntries()` and `analyzeMergedErrorFilters()`
each re-detect and re-read. `analyzeLogBatchFilters()` over the same 3 files
opens 6 (detect + collect).

Deferred: fixing it means one merged pass that pages, aggregates and correlates
at once, which is a restructure of the shared batch pipeline (and it would have
to keep the page's `total` exact under the same filter matcher). The files are
usually a few MB, so the multiplier has not been treated as a defect; the mixed
per-format read (IMP-40) is the worse case.

### IMP-40 · A mixed-format file is read once per format

`analyzeMixedFile()` runs each detected format's stream over the same file
(`analyzeMixedFile` in `src/services/batchAnalysisService.js`), so a file with six
formats is opened and scanned six times: six `createReadStream` passes, six
regex sets per line. That is fine for the 100-line fixtures but wasteful for a
large concatenated log.

Evidence: wrapping `fs.createReadStream` and analysing
`tests/fixtures/mixed_formats.log` counts **7** opens of the same path (1 for the
detection sample + 6 format passes), and the progress callback fires
`{completedFiles: 1…6, totalFiles: 6}` for a single file. A batch that contains the
same file now takes the same one-pass-per-format path (`createMergedContexts()`),
plus one detection read per batch target.

Deferred: a single pass that tries every parser per line needs a shared
"which parser owns this line" mapper (the same ownership table the detector uses)
and a decision about how stack-trace continuation lines attach when several
formats are in flight; bigger than an unattended sweep fix.

### IMP-15 · Extraction cache is keyed on mtime and never evicted

`~/.aem-logs/extracted/<sha1(path|size|mtime)>` grows without bound: re-downloading
the same bundle to the same path (the daily Cloud Manager cycle) creates a new
directory and re-extracts every member.

Evidence: `touch` a bundle, re-run, `ls -1 ~/.aem-logs/extracted | wc -l` increases.

Deferred: needs a cache policy (path-keyed in-place re-extract, plus a sweep of
directories whose archive no longer exists) and a decision about concurrent
readers.

### IMP-16 · `buildSearchText` is rebuilt for every filter test on every event

Each `matcher(event)` call joins ~30 fields into a lowercased string. For a
50k-row batch with several filters this dominates CPU; memoise per event (or
build it once in `normalizeCorrelationEvent`).

### IMP-17 · `/api/cloudmanager/validate-output-directory` ignores the body

The endpoint validates nothing from the request and always answers success; no
dashboard caller. Either implement it against the posted path or remove it.

## Tests and observability

### IMP-36 · `src/index.js` is 28 % covered: every CLI printing branch but httpderror is untested

The two sweeps before this one both changed `src/index.js` (the httpderror
heading, the bundle exit code) and the only test that touches the file asserts a
helper's return value; the renderers that a scripted user actually reads —
bundle, access, request, CDN, dispatcher — never execute, and neither do
`runCloudManagerAnalysis` / `runCloudManagerTail`.

Evidence: `npx jest --coverage` → `src/index.js | 28.39 | 22.22 | 17.39 | 29.69
| 29,48,76-117,122-131,135-162,166-187,191-201,205-218,273-426,431`; a heading
that claims a level the rows do not have (the `8bf2589` defect) is invisible to
the suite until a human reads the output.

Deferred: an output test needs `child_process` spawns against a fixture per log
type, or the printing functions exported and fed a payload — the cheap shape is
the latter, but exporting the six branches is a small refactor this sweep does
not do while `printAnalysisPayload` is being edited for defects.

### IMP-33 · Files over 50 MB run through `worker_threads`, a path no test executes

Every analysis service hands a file larger than `STREAM_THRESHOLD` (50 MB) to
`runAnalysisWorker()` and to `src/workers/analyzeWorker.js`, which is 0 %
covered; the worker bodies in the services are largely uncovered too
(`requestLogService.js:25-43`, `cdnLogService.js:25-43`,
`dispatcherLogService.js:24-54`). Nothing verifies the message protocol
(`{type:'progress'}` / `{type:'result'}`), that the payload is
structured-cloneable, or that the `disableWorker: true` re-entry guard in
`analyzeWorker.js` actually stops the worker from spawning another one — a
regression there only shows on a capture bigger than 50 MB.

Evidence: `npx jest --coverage` → `src/workers/analyzeWorker.js | 0 | 0 | 0 | 0 |
1-42`, and the uncovered ranges above (sweep #57). The path itself was probed by
hand with 53 MB fixtures in `~/.hermes/cache/scratch/`: request 355 000 rows,
error 510 000, dispatcher 714 000, cdn 261 000, httpderror 364 000 — each
returned the same summary shape as the in-process path, so it works today and is
unguarded, not broken.

Deferred: a test needs a file larger than the threshold, which should not be
committed to `tests/fixtures/`; the cheap shape is to make the threshold
injectable (the `disableWorker` option already exists) and build the file in a
temp dir, then compare the worker result with the in-process one.

### IMP-23 · `/analyze/multi-error` and `/filter/multi-error` have no unit coverage

`routes/multiError.js` is 73 % statements / **28.57 % branches**; the bodies of
`/api/analyze/multi-error` (145-156) and `/api/filter/multi-error` (158-178) are
never executed by the unit suite, and they are the only handlers that call
`analyzeMultiError` / `analyzeMergedErrorFilters` at all. They shape their
response through the same `sendBatchAnalyzeResponse`/`sendBatchFilterResponse`
helpers as the covered batch routes, so an API-shape change (the 4202dc5 class of
breakage) reaches the dashboard before any Node test notices.

Evidence: `npx jest --coverage` → `src/routes/multiError.js | 73.13 | 28.57 |
80 | 73.13 | 100,104-105,116,132,147,151-152,159-176,185`; the only unit files
that mount the router post to `/api/raw-events/batch` and `/api/raw-events/multi-error`.

Deferred: this is an uncovered surface, not a wrong verdict — add route-level
tests (or extract the multi-error handlers) the next time their payload changes.

### IMP-18 · `public/app.js` has no unit-level coverage

Everything in the dashboard is exercised only through Playwright, so a pure
function like `setDateRangeBounds`/`normalizeDateTimeForApi` can break without a
fast test — IMP-09 was found by CI, not by the unit suite. Extract the pure
helpers into a module the Node test suite can require.

### IMP-19 · Uncovered branches in `analyzer`/`errorLogService`

`parseTrendTimestamp`'s non-AEM branch and the empty-`daily` return in
`getTrendComparison` are uncovered; several `buildBatchEventMatcher` branches
(`pkg`, category) have no direct test. Coverage is 74 % statements / 61 % branches
for `analyzer.js`.

### IMP-20 · Correlation events document `clientPort` but nobody populates it

LOG-TYPES §6 lists `clientPort` on correlation events; the access parser never
sets it and no test asserts it. Either parse the port from the client token or
drop the claim.

# Log types, detection and bundles

This is the implementation reference for what the analyzer accepts, how it decides
what a file is, and what it does when the answer is "nothing I know".

## 1. Supported types

The single source of truth is [`src/logTypes.js`](src/logTypes.js). Every other
layer — parser, services, routes, worker, batch, CLI, dashboard — derives from it:
aliases, log family, filter panel, Cloud Manager option list, batch buckets.

| Type id | Family | Cloud Manager names | Filter panel |
|---|---|---|---|
| `error` | `aem-error` | `aemerror` | `errorFilters` |
| `request` | `aem-request` | `aemrequest` | `requestFilters` |
| `access` | `apache-access` / `aem-access` | `aemaccess`, `httpdaccess` | `accessFilters` |
| `dispatcher` | `aem-dispatcher` | `aemdispatcher` | `dispatcherFilters` |
| `httpderror` | `httpd-error` | `httpderror`, `httperror` | `httpdErrorFilters` |
| `cdn` | `cdn-json` | `cdn` | `cdnFilters` |

Cloud Manager exposes these per service, per Adobe's
`aio cloudmanager:list-available-log-options`:

- `author`, `publish`, `preview_publish` → `aemerror`, `aemrequest`, `aemaccess`, `cdn`
- `dispatcher`, `preview_dispatcher` → `aemdispatcher`, `httpderror`, `httpdaccess`

`CLOUD_MANAGER_LOG_OPTIONS` in the registry holds that matrix, and the mocked
`aio` used by the UI and tests reads from it, so a new option is one edit.

## 1.1 Line dialects

Formats are not one shape each; the parser accepts the dialects documented below.

- **Dispatcher** — classic `[Sun Mar 29 00:00:00 2026] [I] [pid 1 (tid 2)] …`
  and Cloud Manager / AMS `[17/Jul/2020:23:48:06 +0000] [I] [cm-p…-publish-…] …`
  (zone optional, second bracket optional or holding the pod). Request lines may
  omit `HTTP/x.y`, use `-` for an unknown status, carry negative or absent
  durations, and write `[action miss]` or `[actionmiss]`. All of them parse to the
  same payload (`method`, `url`, `status`, `responseTime`, `farm`, `renderer`,
  `cacheStatus`, `pod`, `requestAction`).
- **Access** — one record shape, two prefixes. Plain Apache common/combined:
  `10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 1234 "-" "curl"`.
  Cloud Manager prefixes the same record with the pod and drops the brackets:
  `cm-p1-e1-aem-author-x - example@adobe.com 30/Apr/2020:17:37:14 +0000 "GET /a HTTP/1.1" 200 1141 "ref" "ua"`.
  A `cm-p…` first token means the pod (and family `aem-access`), otherwise the
  token is the client (or an X-Forwarded-For chain). The client slot accepts the
  same quoted chain (`"1.2.3.4, 10.0.0.1"`) in both prefixes, and the left-most
  hop is the `clientIp`. Timing suffix `ms`/`us`/`s`
  is honoured; `-` for client/user/bytes/status degrades to empty/0/`null`, a
  `-` request column (Apache's `%r` when the request line never arrived — a `408`
  or `400` on a dropped connection) keeps the record with an empty method and
  URL instead of dropping it, and a quoted field may contain Apache's `\"` /
  `\\` escapes.
- **HTTPD error** — Apache 2.4 `[Day Mon DD HH:MM:SS.micro YYYY] [module:level]
  [pid N:tid N] [client ip:port] AHnnnnn: message`, the Cloud Manager form
  `Fri Jul 17 02:19:48.093820 2020 [mpm_worker:notice] [pid 1:tid …] [cm-p…]
  AH00292: …` (the timestamp may be unbracketed and the third bracket is the pod
  rather than the client), and the Apache 2.2 shape `[Wed Oct 11 14:32:52 2000]
  [error] [client 127.0.0.1] message` — no `module:` prefix, no pid bracket. The
  bare severity tokens are matched in lower case, which is how they are told
  apart from a dispatcher record (`[I]`, `[E]`, `[WARN]`); an error log in that
  shape used to score as `dispatcher` and produce events whose `pod` was the
  client address.
- **Request** — `31/Mar/2009:11:32:57 +0200 [379] -> GET /path HTTP/1.1` (AEM 6.5)
  and `29/Apr/2020:19:14:21 +0000 [137] > POST /path HTTP/1.1 [cm-p…]` (Cloud
  Service): both arrows, pod optional.
- **Error** — Cloud Manager (`[cm-p…] *LEVEL* [thread]`), simple, HTTP-context and
  ISO variants; ISO timestamps take any offset (`Z`, `+05:30`, `-05:00`) with the
  fraction optional. Unindented exception lines are continuations, not records.
- **CDN** — JSON lines with `timestamp` + `status`; missing timing fields degrade
  to 0, never `NaN`.

Timestamps carrying an explicit zone are converted with that zone
(`parseRequestTimestamp`), so access/request/dispatcher events sort and bucket
identically on a developer machine and on CI.

## 2. File name detection

`resolveLogTypeFromFileName()` lowercases the whole path and returns the first
definition whose alias is a substring. Two consequences are deliberate:

- Aliases are ordered most-specific first (`httpderror`/`httperror` before
  `error`, `aemaccess`/`httpdaccess` before anything else containing `access`).
  Reordering the definitions reorders detection, so the array is the priority
  list, not an alphabetical one.
- Apache's own defaults are matched as full names (`error.log`, `access.log`,
  `error_log`), never as a bare `error`/`access`: a path such as
  `/content/accessibility/error-report.log` must not be forced into a parser by
  a directory name.

## 3. Content detection (the file name is a hint, not a verdict)

`detectLogSignature(filePath)` samples up to 50 lines — gunzipped when the file
ends in `.gz` — and scores every parser:

1. Lines that only continue a record (indented stack frames, `at …`,
   `Caused by:`, `Suppressed:`, `… N more`) are excluded, because an AEM error
   log is mostly stack trace and counting them made every error log look half
   unparsable.
2. Each parser is tested in specificity order: Apache error (2.4 and the 2.2
   shape), dispatcher, AEM access, Apache access, request, CDN JSON, AEM error.
   Apache error before dispatcher matters: a 2.2 record
   (`[Wed Oct 11 14:32:52 2000] [error] [client …] …`) also fits the dispatcher
   shape, and testing dispatcher first routed whole error logs to the dispatcher
   parser. The line-level detector (`detectLogTypeFromLine` /
   `detectLogFamilyFromLine`), which the local tail and the first-line sniff in
   `detectLogTypeAndCreateStream` use, follows the same order — otherwise the
   sniff overrode a correct `httpderror` signature with `dispatcher` and the
   analysis published a dispatcher payload whose `pod` was the client address.
3. The highest match count wins, regardless of the file name. This is what makes
   an Apache `error.log` parse as `httpderror` instead of silently producing an
   empty AEM error report, and what makes `dispatcher_httperror_*.log` parse as
   `httpderror` instead of `dispatcher` (the alias `httperror` used to fall
   through to the `dispatcher` substring).
4. A ratio under `DETECTION_MIN_MATCH_RATIO` (0.6) still parses when the file
   name agrees with the winning parser — a canonical Cloud Manager name
   (`author_aemerror_*.log`) outranks weak content, e.g. a mostly-`INFO` file.
   The signature then carries a `warning` that reaches the payload, the CLI and
   the dashboard. With no name agreement, the file is **unsupported** and the
   reason reports the real counts (`only 1 of 5 sampled lines matched the error
   parser`), which now match `matchedLines`/`consideredLines` in the signature.
5. Zero matches on a non-empty file is **unsupported**, with the reason
   (including what the file name suggested) and the first three sample lines.

Zone-less ISO stamps (`2026-03-29T00:00:01.123 *ERROR* …`) are a supported AEM
shape: the zone group is optional in the ISO parser, the raw stamp is kept, and
every downstream filter reads it as UTC. Before, they matched no family at all
and were reported as an unknown format.

Framing is handled before the patterns: CRLF endings, a UTF-8 BOM on the first
line, a missing final newline and blank lines between records all parse. The BOM
used to swallow the first error record silently.

A file that mixes dialects is analysed **per record**: every parser's stream
skips lines it does not own, so each of the six runs over the file and every
record is counted by the parser that understands it. The payload carries
`logType: 'mixed'`, `mixedFile: true`, per-format `summary.byType` and one
`sources` entry per format, and the CLI prints a "Mixed File Summary". The batch
view (`/api/analyze/batch`) expands the same file into one context per format, so
a batch that contains a mixed file reports the same records and per-format
buckets as `/api/analyze` does for it. The floor
is 10 % of the sampled lines — one stray foreign record in a long file stays a
single-type analysis with no warning. Before this, the minority rows were
dropped (and, for a while, dropped silently). Inside a bundle a mixed member
counts its records as rows, the same way a dispatcher file counts its events.
`tests/fixtures/mixed_formats.log` is the reference corpus for this; where two
shapes overlap, the record belongs to exactly one parser — an Apache 2.2 error
record (`[Wed Oct 11 …] [error] [client …]`) is httpderror, never a dispatcher
event, which is the same precedence the detector uses.

Record shapes that are **rejected on purpose** (each fails with
`Unknown log format` and a reason, never a half-parsed file): unpadded
`d.M.yyyy` AEM stamps, an access line without the `%b` bytes column, a request
line without `HTTP/x`, an access line whose vhost precedes the client slot, a
referrer without a user-agent, and a non-uppercase HTTP method. See
`docs/LOG-FORMAT-COVERAGE.md` for the full matrix and `docs/IMPROVEMENTS.md`
(IMP-01, IMP-02, IMP-37) for the decision that is still open on each.

The signature carries the evidence: `detectedBy`, `matchedLines`,
`consideredLines`, `matchRatio`, `sampleLines`, `warning`. `buildAnalysisResponse`
copies it into every payload as `detection` (including `warning`), so "detected
but empty" is explainable instead of silent.

## 4. Archives (Cloud Manager "Download Logs")

A Cloud Manager download is a ZIP. `src/utils/archive.js` reads it with Node's
own zlib — no `unzip` binary needed:

- `listEntriesFromBuffer()` parses the end-of-central-directory record (Zip64
  aware) and the central directory.
- Extraction is bounded: 500 entries, 5 GB per entry, 8 GB total. A member that
  cannot be decompressed (unsupported method, corrupt deflate) fails **alone**:
  the other members are still analysed and the bundle reports
  `N analysed, M failed` plus a warning naming the member. The failure list is
  stored in the cache marker, so a cached rerun reports the same counts.
- Every entry is reduced to a basename before writing, so `../../etc/passwd`
  cannot escape the extraction directory.
- Only `.log`, `.txt` and `.gz` entries are extracted; nested `.gz` stays
  compressed and is gunzipped by the parser.
- Extractions are cached under `~/.aem-logs/extracted/<sha1(path|size|mtime)>`
  with a `.extracted.json` marker, so re-analysing the same bundle is free.
  `AEM_LOG_EXTRACT_DIR` overrides the root (used by tests).

`analyzeResolvedLogFile('<bundle>.zip')` analyses every member and returns a
`bundle` payload: per-file `logType`/`rows`/`warning`, `summary.byType`, merged
`timeline` and `filterOptions`, concatenated `results` and a `warnings` array.
`results` is capped at 2000 rows; when it is, `resultsTruncated` is `true` and
`warnings` says `Only the first 2000 of 3000 rows are included.` — the summary
still counts every row. `resolveAnalysisTargets()` expands archives too, so the
multi-file and batch paths accept a zip directly.

## 5. Access logs

`access` covers both `httpdaccess` (Apache common/combined, optional referrer,
user-agent and timing) and `aemaccess` (AEM's `timestamp [thread] ip METHOD url
HTTP/x status bytes time`).

- Timing units are honoured: `us` → ms (`8us` = 0.008 ms), `s` → ms, `ms` or a
  bare number → ms. Apache's `%D` (microseconds) used to be reported as
  milliseconds, inflating every request by 1000×.
- An X-Forwarded-For chain in the client field is split: `clientIp` is the
  left-most hop, `forwardedFor` keeps the whole chain. A combined chain used to
  fail the pattern entirely and drop the line.
- The analysis (request service) reports `summary.totalBytes`,
  `filterOptions.clientIps`, method/status distributions, latency percentiles,
  and the access dashboard panel filters on method, status, client IP and
  response time. Access used to fall through to the *error* filter panel.

## 6. Batch and correlation

`batchAnalysisService` routes each file through `ENTRY_STREAM_FACTORIES`
(one factory per type) instead of "request/CDN, else error". Trackers keep
per-type buckets:

- `dispatcher`: `farms`, `renderers`, `filterActions`, `cacheStatuses`, `levels`
- `httpderror`: `modules`, `errorCodes`, `clientIps`, `levels`
- `access`: `methods`, `statuses`, `clientIps`, `urls`

The filtered batch summary (`/api/filter/batch`, `/api/raw-events/batch`) builds
`filterOptions` from the same buckets, so a dispatcher or httpderror batch
offers the farms/modules/errorCodes it counted instead of an empty list. It
counts the same rows the analysis counts: a dispatcher record that carries a
request line contributes one `totalRequests` and one `requests` in its hourly
bucket, while an ALLOW/BLOCK admission row contributes neither — the rule
`analyzeDispatcherLog()` and the batch tracker already used.

`summary.byType` has a bucket for every definition in the registry, so
`byType.dispatcher.events` is no longer `undefined`. Correlation events carry
`farm`, `renderer`, `filterAction`, `filterPath`, `module`, `errorCode`,
`bytes`, `clientPort` and `forwardedFor`, and `getTimestampValue()` understands
the Apache `Mon Mar 30 09:12:33.123456 2026` form (microseconds made
`Date.parse` fail, which sorted those events at epoch 0).

Before this wiring, a four-file batch of error + access + dispatcher + apache
logs reported events only from the error log.

Hourly buckets are keyed `YYYY-MM-DD HH` from the wall clock written in the
line, for every dialect (`29/Mar/2026:05:10:01 +0000`, `05.04.2026 00:00:00.000`,
`Sun Mar 29 14:21:00 2026`, ISO, and the microsecond Apache form). Slicing the
raw timestamp to 13 characters only worked for ISO: a CLF hour collapsed 00–09
into `29/Mar/2026:0`, the dispatch form bucketed into `Sun Mar 29 00`, the
heatmap keyed its columns `Sun Mar 29` and its hour as `NaN`, and `hourOfDay`
could never match those events. `getHourBucket()` in `correlationService` is the
single derivation; batch trackers, the merged timeline, the heatmap and the
correlation timeline all use it, so a mixed batch reports one axis.

The same helper now backs the single-file views: `requestLogService`,
`cdnLogService` and `/api/filter` used to slice the timestamp themselves
(`substring(0, 13)` / `substring(0, 14)`), which produced three different key
shapes for one instant (`2026-03-29T00:`, `2026-03-29T00`, `2026-03-29 00`)
and merged hours 00–09 of a request log into one bucket.

### Filters and summaries

- Date bounds share one parser (`utils/dates.parseTimestampAsUtc`): an explicit
  `Z`/`±hh:mm`/`±hhmm` offset wins, a zone-less ISO bound (space- or
  `T`-separated, which is what the dashboard sends) means UTC, and RFC-1123
  (`Sun, 05 Apr 2026 00:00:01 GMT`) parses. A bound that cannot be parsed is
  reported, not silently ignored. `from`/`to` and their dashboard/README
  spelling `startDate`/`endDate` are one vocabulary on every single-file and
  batch route: /api/raw-events used to read only `from`/`to`, so a
  `startDate` bound (or a bad one) was dropped while /api/filter and the batch
  pages applied or rejected it.
- Numeric predicates are reported the same way: `status`/`httpStatus`,
  `minTime`/`minResponseTime`, `maxTime`/`maxResponseTime` and the CDN
  `minTtfb`/`maxTtfb`/`minTtlb`/`maxTtlb` bounds must read as numbers. A value that
  cannot (`status: "5xx"`) used to be dropped by the single-file filters, which
  returned the whole file with `success:true`, while the batch matcher compared
  the resulting NaN against every row and answered zero rows. Every route now
  fails the request with `Invalid status code` / `Invalid minimum response
  time` … instead of answering a verdict it did not compute.
- A numeric predicate that *does* read is applied even when it is `0`: presence
  decides, not truthiness (`utils/filters.toNumericBound`). The single-file
  filters guarded the bound with `if (targetMaxTime && …)`, so `maxTime: 0`
  returned the 1200 ms row with `success:true` while the batch matcher — which
  tested presence — returned only the 0 ms rows. A 0 ms response or CDN TTFB is
  a real measurement (an instant cache hit), so all routes now agree at zero the
  same way the batch already did for `hourOfDay: 0`.
- A *blank* numeric predicate is no predicate, in every spelling: absent, empty
  and spaces-only all mean "no bound" and every route reads them through
  `toNumericBound`. The batch matcher tested `!== ''`, so a spaces-only
  `maxTime` reached `Number()` as 0 and the batch answered only the 0 ms rows
  while `/api/filter` answered the whole file.
- `level` is normalised the same way on every route: the value is trimmed and
  uppercased and `ALL` (any case) means no filter. `buildEntryFilter` compared
  the raw string, so `level: "all"` — the spelling a query string usually
  carries, and the name its own `levelCounts` bucket uses — selected nothing
  and the single-file page returned zero rows with `success:true` while the
  batch answered every row; likewise `level: "error"`.
- The merged timeline sorts by real instants: zone-less CLF dispatcher stamps
  (`29/Nov/2022:07:35:17`) are read as UTC like zone-less ISO, instead of
  falling to epoch 0 and dragging hours-apart events into one incident.
- Every filter option the batch publishes is honoured by the batch matcher:
  `pod`, `clientIp`, `farm`, `filterAction`, `module`, `errorCode` (`code`),
  `method`, `status` (`httpStatus`), `cache`
  (`cacheStatus`), `country` (`clientCountry`), `pop`, `host`, `sourceFile`, `hourOfDay`, `level`,
  `logger`, `thread`, `package`, `exception`, `category`, `minTime`/`maxTime`
  (aliases of `minResponseTime`/`maxResponseTime`); an alias is honoured whether
  it arrives at the top level or inside `filters`, the two positions the
  dashboard uses. The free-text `search`
  reads log content only — matching the file name returned every row of that
  file in the table and the CSV while the single-file view returned none. The
  content includes the Apache error `module` and `errorCode` columns, which the
  single-file httpderror search already read, and the `pod` (Cloud Manager
  instance id) the row's JSON pane renders — a batch search for a pod used to
  return no rows while the single-file httpderror view matched the same text.
  The single-file request/access view searches the same content: `timestamp`,
  `method`, `url`, `status`, `responseTime`, `clientIp`, `pod`, `host`, `cache`,
  `userAgent`, `requestId` and the CDN/tenant fields. It used to compare the
  term with `entry.url` only, so a search for a pod, an IP, a status or the
  timestamp the row header renders returned none while the batch returned the
  row — and a record whose request line is `"-"` skipped the comparison
  altogether, so a term no field contained still listed it. The single-file
  error view searches the displayed timestamp and the instance id
  (`instanceId`/`pod`) too; it read only message/logger/thread/stack, so a date
  fragment or an instance id matched in the batch table and the CSV and
  returned no rows from `/api/raw-events`. The single-file CDN view now
  searches `timestamp`, `url`, `method`, `status`, `cache`, `clientIp`,
  `country`, `pop`, `host`, `requestId`, `userAgent` and `contentType`;
  `buildCDNFilter` used to accept `search` and ignore it, so a CDN search
  returned the whole file with `success:true` while the batch filtered the same
  rows. `/api/raw-events` applies the four CDN timing bounds
  (`minTtfb`/`maxTtfb`, `minTtlb`/`maxTtlb`); it copied only the TTFB pair, so a
  TTLB bound filtered the `/api/filter` summary and returned every row from the
  table.
- The batch page reports `levelCounts` for the level-agnostic filter set, like
  the single-file page and `/api/raw-events/multi-error`: the level tabs stay a
  partition of every matching row while the table pages only the selected
  level, so selecting `WARN` no longer zeroes the `ERROR` tab's count.
- A batch summary and the single-file summary of the same request or access log
  now carry the same aggregates: `totalRequests`, `avgResponseTime`,
  `p50/p95/p99`, `slowRequests`, `totalBytes` and the
  `methods`/`statuses`/`clientIps` buckets. This holds for `/api/analyze/batch`,
  `/api/filter/batch` and `/api/raw-events/batch`, not just the analysis payload.
  A record with no timing column contributes **no** latency sample, so a log
  without durations reports `null` (`n/a` in the CLI) instead of a measured
  `0 ms`.
- `summary.byType` covers every file, including a file detection reports as
  `unknown`, so `sum(byType.*.files) === summary.totalFiles`.
- A batch member that detection calls **unsupported** (§4/5) contributes no
  rows: the batch used to hand it to the AEM error-stream fallback, so a file
  with one error record among prose contributed an event that `/api/analyze`
  refuses to report, and the payload answered `success: true` with no reason.
  The member stays in `byType`/`sources` (with `supported: false` and the
  detection `warning`), `summary.failedFiles` counts it, and
  `/api/analyze/batch`, `/api/filter/batch` and `/api/raw-events/batch` report
  `unsupportedSources` (`fileName`, `filePath`, `reason`) plus a
  `warnings` line — the same report a bundle gives for a member it could not
  analyse. A partially unsupported batch still returns the rows it understood;
  the dashboard raises the warnings as a toast.

## 7. Adding a type

1. Add a definition to `LOG_TYPE_DEFINITIONS` in `src/logTypes.js` (logType,
   logFamily, aliases, panelId, order).
2. Add the line patterns and `parseXLine` / `createXLogStreamFromLines` in
   `src/parser.js`, and score it in `scoreLogFamilies()`.
3. Add an analysis service and route it in `src/services/logAnalysisService.js`.
4. Add the stream factory to `ENTRY_STREAM_FACTORIES` and a tracker branch in
   `batchAnalysisService` (buckets + `trackSourceEntry`).
5. Add the payload shape in `buildAnalysisResponse`, a CLI branch in
   `src/index.js`, and a `panelId` section in `public/index.html` plus its
   payload builder, population branch and event renderer in `public/app.js`.
6. Add a fixture under `tests/fixtures/` and cover it in
   `tests/unit/logTypes.test.js`, `detectionScoring.test.js` and
   `batchMixedTypes.test.js`.

The registry exists so step 7 (updating every duplicated list by hand) is no
longer a source of "half-wired" types.

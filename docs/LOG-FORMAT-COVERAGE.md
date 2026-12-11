# Log format coverage

What each supported format is guaranteed to parse, which record shapes are
rejected on purpose, and where each guarantee is pinned by a test. The unit
suite is the source of truth: a case listed here as *pinned* has a test that
fails if the behaviour changes.

Fixture identifiers are synthetic. Every program/environment pair in the corpus
is `p12345/e67890`, `p12346/e67891`, `p1234/e67892`, `p1234/e67893`,
`p1234/e67894` or the obviously fake `p123-e456`; hostnames are the matching
`[author|publish]-p<id>-e<id>.adobeaemcloud.com`. Nothing here is a real Cloud
Manager program, environment, tenant or capture.

## 1. AEM error log

| Case | Status | Evidence |
|---|---|---|
| Classic `DD.MM.YYYY HH:mm:ss.SSS [pod] *LEVEL* [thread] logger msg` | parsed | `author_aemerror.log`, `parser.test.js` |
| ISO with `Z`, `+05:30`, `-05:00` | parsed | `aemerror_iso_offset.log`, `aemerror_iso_negative_offset.log`, `boundTimezoneOffsets.test.js` |
| ISO with no zone (Cloud Manager trims it) | parsed, read as UTC | `auditRegressions.test.js` |
| Stack frames as continuation lines (`\tat …`, `Caused by:`, `… N more`) | excluded from scoring, kept on the record | `detectionScoring.test.js` |
| Unindented exception line after a record (`java.io.IOException: …`) | counted as a continuation | `fffe1d5` case in `detectionScoring.test.js` |
| INFO-only file (detected, nothing actionable) | detected `error`, 0 rows, warning | `aggregateGuards.test.js` |
| CRLF endings, UTF-8 BOM, no trailing newline, blank lines | parsed, first record not lost | `formatEdgeCases.test.js` |
| Unicode message, 8 KB line | parsed intact | `formatEdgeCases.test.js` |
| Leap day (29.02.2024) | parsed, bucketed `2024-02-29` | `formatEdgeCases.test.js` |
| `d.M.yyyy` (unpadded day/month) | **rejected** — custom pattern, no capture | `formatEdgeCases.test.js` |

## 2. AEM request log

| Case | Status | Evidence |
|---|---|---|
| Outbound `->` (6.5) and `>` (Cloud Service) | parsed | `author_aemrequest.log`, `formatEdgeCases.test.js` |
| Response `<-` / `<`, with and without pod | parsed | `author_aemrequest.log` |
| Classic 2009 shape without the trailing pod | parsed | `author_aemrequest_2009.log`, `requestClassicFormat.test.js` |
| Content-store dialect | parsed | `author_aemrequest_cs.log` |
| Response with no matching outbound record | parsed as a response row | `formatEdgeCases.test.js` |
| Lowercase month (`29/mar/2026`) | parsed | `formatEdgeCases.test.js` |
| Truncated final line | skipped, file still parsed with a warning | `formatEdgeCases.test.js` |
| No HTTP version (`-> GET /a`) | **rejected** — AEM always writes it | `formatEdgeCases.test.js` |

## 3. Access logs (`aemaccess`, `httpdaccess`, Apache combined)

| Case | Status | Evidence |
|---|---|---|
| Apache combined, `%b` + referrer + UA + `15ms` | parsed | `publish_httpdaccess.log` |
| Cloud Manager `cm-p… - user ts "req" status bytes` | parsed | `author_aemaccess.log` |
| `-` status (upstream answered nothing) | parsed, `status: null`, latency kept | `publish_httpdaccess_unknown_status*.log` |
| `-` request column (dropped handshake, 408/400) | parsed, empty method/URL, status+bytes kept | `publish_httpdaccess_empty_request.log` |
| Escaped quotes / backslashes in referrer and UA | unescaped | `accessPrecision.test.js` |
| X-Forwarded-For chain, quoted and unquoted, pod-prefixed | left-most client + hops | `publish_httpdaccess_xff_chain.log` |
| IPv6 client (`[2001:db8::1]`) | parsed | `accessPrecision.test.js` |
| Timing `us` / `ms` / `s` | unit-aware (`8us` → 0.008 ms) | `accessPrecision.test.js` |
| No timing token | `responseTime: null` (no fabricated 0) | `auditRegressions.test.js` |
| HTTP/2, HTTP/3, no version token | parsed | `formatEdgeCases.test.js` |
| Unicode URL, `+0530` offset | parsed | `formatEdgeCases.test.js`, `access_offset_aemaccess.log` |
| Single-digit day (`[5/Mar/2026:…]`) | **rejected** — CLF is 2-digit | `formatEdgeCases.test.js` |
| No `%b` bytes column | **rejected** — custom LogFormat | `formatEdgeCases.test.js` |
| Referrer without UA; vhost before the client; lowercase method | **rejected** — see IMP-02 | `formatEdgeCases.test.js` |

## 4. Dispatcher

| Case | Status | Evidence |
|---|---|---|
| Classic `[Sun Mar 29 00:00:00 2026] [I] [pid 1 (tid 2)] …` | parsed | `dispatcher_aemdispatcher.log` |
| Cloud Manager `[17/Jul/2020:23:48:06 +0000] [I] [cm-p…] …` | parsed | `dispatcher_cm_cd.log` |
| Zone-less CLF stamp (no `+HHMM`) | parsed, read as UTC | `dispatcher_cm_cd.log`, `auditRegressions.test.js` |
| `-` status, negative duration, missing duration | parsed | `dispatcherCmFormat.test.js` |
| `[action miss]`, `[actionmiss]`, `[action none]` | parsed | `dispatcherCmFormat.test.js` |
| No pod bracket | parsed, `pod: ''` | `formatEdgeCases.test.js` |
| Microsecond fraction / DST-gap wall clock | parsed, bucketed by written clock | `formatEdgeCases.test.js`, `httpdErrorLogService.test.js` |

## 5. Apache / Cloud Manager error log (`httpderror`)

| Case | Status | Evidence |
|---|---|---|
| 2.4 `[ts] [module:level] [pid N:tid N] [client ip:port] AHnnnnn: msg` | parsed | `dispatcher_httpderror.log` |
| Cloud Manager pod bracket, module-less | parsed | `dispatcher_httpderror.log` |
| Apache 2.2 `[Wed Oct 11 14:32:52 2000] [error] [client 127.0.0.1] …` | parsed, routed to httpderror (not dispatcher) | `apache_error_legacy_2_2.log`, `legacyHttpdRouting.test.js` |
| IPv6 client bracket, ±:port | parsed | `httpdErrorParser.test.js` |
| `AHnnnnn` codes, module and code filters | parsed / filterable | `httpd_error_search_fields.log` |
| Misleading file name (`error.log`, `httperror`) | content wins | `detectionScoring.test.js` |
| CRLF, BOM | parsed | `formatEdgeCases.test.js` |

## 6. CDN

| Case | Status | Evidence |
|---|---|---|
| NDJSON record (CloudFront-shaped) | parsed | `cdn_2026-03-29.log` |
| Gzipped export (`.gz`, uppercase `.GZ`) | parsed | `e2e/test-data/author_cdn_2026-03-29.log.gz`, `gzipExtensionCase.test.js` |
| String-typed numbers (`"ttfb":"12"`) | coerced; averages correct | `formatEdgeCases.test.js` |
| Missing optional fields | parsed, absent fields null | `formatEdgeCases.test.js` |
| BOM / CRLF NDJSON | parsed | `formatEdgeCases.test.js` |
| TTLB bounds | filterable | `cdn_ttlb_bounds.log` |
| TSV export | **rejected** — no parser for it | `cdn_tsv.log`, `detectionScoring.test.js` |

## 7. Containers and file handling

| Case | Status | Evidence |
|---|---|---|
| Cloud Manager bundle `.zip` (6 members) | every member analysed | `cloudmanager-bundle.zip`, `bundleAnalysis.test.js` |
| `.zip` with a member that cannot be decompressed | that member fails alone, `N analysed, M failed` | `archive.test.js`, `auditRegressions.test.js` |
| Zip-slip entry (`../../x`) | reduced to a basename | `archive.test.js` |
| `.zip` with no log members | loud error, stable on rerun | `archive.test.js` |
| Corrupt/truncated `.gz`, corrupt `.zip` | loud error, exit 1 | `cliBundleExit.test.js` |
| Uppercase `.GZ` / `.LOG` | parsed | `gzipExtensionCase.test.js` |
| A file mixing dialects | every record analysed by its own parser (`logType: 'mixed'`, `byType` per format) | `mixed_formats.log`, `formatEdgeCases.test.js` |
| Empty, whitespace-only, binary garbage | unsupported with a reason | `formatEdgeCases.test.js` (empty), `detectionScoring.test.js` (garbage) |

## Known gaps

Record shapes we cannot read yet are recorded in `docs/IMPROVEMENTS.md` rather
than silently accepted: IMP-01 (bare timing units), IMP-02 (access LogFormat
variants), IMP-37 (the rejected shapes above). The mixed-dialect warning only
covers files whose minority parser scores at least 10 % of the sampled lines.

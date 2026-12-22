# Architecture of the Log-Parser Parity Work

This document describes how the parser registry, content-scored detection, ZIP
bundle support, access/HTTPD parsing, mixed/batch analysis, and dashboard/CLI
surfaces fit together.

## High-level flow

```mermaid
flowchart TD
  A[CLI: src/index.js] --> L[logAnalysisService.analyzeResolvedLogFile]
  B[Dashboard / API routes] --> L
  B2[Batch routes /api/*/batch] --> BA[batchAnalysisService]
  A2[Cloud Manager service] --> L

  L -->|.zip| AR[utils/archive.js<br/>extract + bound + cache]
  AR --> L

  L --> DS[parser.detectLogSignature<br/>sample 50 lines, score families]
  DS -->|content/name + confidence| SIG{signature}
  SIG -->|unsupported| ERR[explicit error + sample lines]
  SIG -->|mixed| MIX[batchAnalysisService.analyzeMixedFile]
  SIG -->|single type| RT[parser.detectLogTypeAndCreateStream]

  RT --> SVC{service by logType}
  SVC --> E[errorLogService]
  SVC --> R[requestLogService<br/>request + access]
  SVC --> C[cdnLogService]
  SVC --> D[dispatcherLogService]
  SVC --> H[httpdErrorLogService]

  E --> PAY[payload shaping<br/>warning / detection metadata]
  R --> PAY
  C --> PAY
  D --> PAY
  H --> PAY
  MIX --> PAY
  PAY --> OUT[CLI output / JSON response / dashboard workspace]
```

## 1. Log-type registry — `src/logTypes.js`

`LOG_TYPE_DEFINITIONS` is the single source of truth for the six supported log
families. Each entry carries:

- `logType` / `logFamily` identifiers;
- UI `label` / `shortLabel` and `panelId` (`accessFilters`, `mixedFilters`, etc.);
- `workerService` name used by worker threads;
- ordered `aliases` used by filename resolution.

Alias order is intentional: specific names (`httpderror`, `httperror`,
`aemaccess`, `aemdispatcher`) come before generic substrings (`error`,
`access`, `dispatcher`). `resolveLogTypeFromFileName()` scans top-down and the
first substring match wins.

The registry is consumed by `parser.js` (filename hints), `cloudManagerService.js`
(`CLOUD_MANAGER_LOG_OPTIONS` matching Adobe's available log options), and
`batchAnalysisService.js` (type ordering). Keeping it pure data with no requires
avoids require cycles.

## 2. Detection pipeline — `src/parser.js`

Detection is content-first and name-second:

1. **Sampling:** `readLogSampleLines()` reads up to 50 non-empty lines. `.gz`
   files are gunzipped before sampling so compressed logs are not scored as
   binary noise.
2. **Scoring:** `scoreLogFamilies()` tests each sampled line against parsers in a
   deliberate order: HTTPD error (2.4 + legacy 2.2) before dispatcher (an Apache
   2.2 line also matches the generic dispatcher shape), then access, request,
   CDN JSON, and error formats. Stack-trace / continuation lines are ignored once
   a record has been seen so they do not dilute the match ratio.
3. **Signature:** `detectLogSignature()` returns `logType`, `logFamily`,
   `supported`, `detectedBy` (`content`, `filename`, `archive`, `empty-file`),
   `matchedLines` / `consideredLines` / `matchRatio`, `sampleLines`, and warnings.
4. **Decision rules:**
   - no readable lines → unsupported (or filename hint with a warning);
   - two or more families each ≥10% of sampled lines → `mixed`;
   - best match ≥60% (or filename agrees with the content winner) → single type;
   - weak/zero matches → unsupported with an actionable reason, never
     `supported: true` with zero rows.

Every detected-but-empty result goes through `applyRowWarning()` in
`logAnalysisService.js`, which attaches `emptyResult`, `warning`, and sample
lines for the CLI and dashboard.

## 3. Analysis routing — `src/services/logAnalysisService.js`

`analyzeResolvedLogFile()` is the shared entry point used by the CLI, the
WebSocket/dashboard analysis handler, and the API routes:

- `.zip` → `analyzeArchive()` bundle path;
- `mixed` → `analyzeMixedFile()` batch-shaped payload;
- single type → `detectLogTypeAndCreateStream()` then the matching service:
  - `error` → `errorLogService` (one-pass metrics, grouping, errors/warnings,
    timeline, categories, exceptions);
  - `request` / `access` → `requestLogService` (methods, statuses, p50/p95/p99
    latency, slow requests, pods, client IPs, X-Forwarded-For chains, access
    panel filter options);
  - `cdn` → `cdnLogService` (TTFB/TTLB, cache hit ratio, status/country/PoP/host);
  - `dispatcher` → `dispatcherLogService` (requests, filter actions, farms,
    renderers, cache statuses, slowest requests);
  - `httpderror` → `httpdErrorLogService` (severity counts, modules, AH error
    codes, grouping, client IPs).

Services stream large files through async iterables and switch to worker threads
above `STREAM_THRESHOLD` (50 MB) via `src/workers/analyzeWorker.js`.

## 4. ZIP bundle support — `src/utils/archive.js`

Cloud Manager bundles are handled without external binaries:

- **Read:** parse End of Central Directory (including ZIP64 extras), locate the
  central directory, and read local headers/data descriptors.
- **Extract:** inflate method 8 (`zlib.inflateRawSync`) or copy stored entries;
  reject unsupported compression and inconsistent sizes.
- **Safety bounds:** entry count (`MAX_ARCHIVE_ENTRIES`), per-entry and total
  uncompressed size caps, and zip-slip protection by reducing every member name
  to a safe basename and validating the extension.
- **Cache:** extracted files live under `~/.aem-logs/extracted` (overridable via
  `AEM_LOG_EXTRACT_DIR`) keyed by archive path + size + mtime, with a
  `.extracted.json` marker recording files and per-member failures. Failed
  extractions are not cached as empty successes.
- **Analysis:** `analyzeArchive()` runs each member through
  `analyzeResolvedLogFile()` (recursively supporting single, mixed, `.gz`) and
  merges summaries, `byType`, filter options, timelines, and results (capped).
  Failed members stay in the `files` list with warnings so `analysed` vs
  `failed` is explicit. An all-failed archive sets `success: false` and exits
  non-zero in the CLI.

## 5. Mixed files and batch parity — `src/services/batchAnalysisService.js`

### Mixed single files

When detection finds ≥2 families above the 10% share threshold, `mixedTypes`
lists them. `analyzeMixedFile()` runs each family's stream/parser over the same
file and merges records into the batch payload shape: `sources`, `summary.byType`,
shared `filterOptions`, one timeline axis, and source attribution on every row.
This makes the single-file CLI/API result match what a multi-file batch reports.
The API exposes it on `POST /api/analyze`, and the dashboard batch flow consumes
the same shape through `/api/analyze/batch`, `/api/filter/batch`, and
`/api/raw-events/batch`.

### Multi-file batches

`/api/analyze/batch` accepts a comma-separated list (or arrays of paths/globs/
directories resolved by `utils/files.js`). It:

1. refuses unsupported members explicitly instead of half-parsing them;
2. analyses every member and sums `totalFiles`, `totalEvents`, error/request
   counts and per-type buckets (`byType`) with a union of optional keys;
3. merges filter options, timelines, unique counts and correlation data;
4. preserves source attribution (`sourceFile`, `sourceName`) so filtering and
   exports can trace each row back to its file.

Filter routes and raw-event batch routes share the same alias normalisation
(`utils/filterAliases.js`) and validation (`utils/filters.js`, `utils/regex.js`)
so predicates such as `status=404`, `minResponseTime=100`, `country=US`, or
`cache=HIT` behave the same in single and batch views.

## 6. HTTP paths and validation boundaries

- `src/index.js` (CLI): subcommands `analyze`, `dashboard`, `cloudmanager
  analyze|tail`, and default path → local analysis. It prints formatted summaries
  for every log type, mixed files, and bundles; exits non-zero on unsupported
  files, failed bundles, and failed tails.
- `src/server.js`: Express app with WebSocket analysis/live-tail handlers,
  static assets resolved relative to the package (`public/`), request IDs, JSON
  body limits, and sanitized error responses. Browser launch is platform-aware
  (`open` / `%ComSpec% start` / `xdg-open`).
- **Cross-platform I/O:** `cross-spawn` invokes the Adobe `aio` CLI directly on
  macOS/Linux and its `.cmd` shim on Windows without a shell; `path` helpers are
  used for cache/extraction paths and file names; CRLF log lines are accepted by
  both the streaming and readFile paths; archive names normalize `\` and `/`.
- `src/routes/analyze.js`: `/api/analyze` and SSE `/api/analyze/stream`
  (small-file guard; archives must use the regular endpoint).
- `src/routes/events.js`: `/api/raw-events` (paginated/filterable single-file
  events for all six types).
- `src/routes/filter.js`: `/api/filter`, `/api/trend` (cross-type filtered
  summaries and timeline/correlation).
- `src/routes/multiError.js`: batch, mixed and multi-error analyze/filter/raw
  events endpoints.
- `src/routes/export.js` and `src/routes/cloudManager.js`: exports, alerts, and
  Cloud Manager program/environment/log-option/download/tail flows.
- `src/utils/files.js`: `validateFilePath()` checks extension allowlist
  (`.log`, `.txt`, `.gz`, `.zip`), existence, regular-file type, and 5 GB limit;
  directory scans and archive extraction are bounded. The local-path feature
  intentionally reads operator-selected paths, so file reads in parser/services
  are annotated as reviewed taint sinks where Sonar flags them.

## 7. Dashboard mapping

The dashboard (`public/index.html`, `public/app.js`, `public/style.css`) renders
the payload shapes produced above:

- result view tabs: Events, Charts, Pinned, Live Tail;
- log-type filter panels: error, request, access, CDN, dispatcher, HTTPD error,
  plus mixed tabs (Error / Request / CDN) for batches;
- bundle workspace: `logType: "bundle"` renders the archive summary and one row
  per extracted member (type, rows, failure warnings) without calling the
  single-file raw-events endpoint;
- single mixed files reuse the batch workspace and `/api/raw-events/batch` with
  a one-element input list, so filters/pagination work identically;
- shared filter vocabulary and alias handling across single and batch views;
- amber warning toasts for low-confidence/mixed notices, red error toasts only
  for failures/empty results;
- Cloud Manager source mode with program/environment pickers, tier/log option
  tabs, cache history (home-relative `~` cache display), download progress, and
  live tail controls;
- export buttons for CSV/JSON/PDF and instance/pod visibility controls.

The dashboard receives log type and `filterOptions` from the server; the
authoritative type list lives in `src/logTypes.js` on the backend, while the UI
keeps its own label/icon/panel mapping for rendering.

## 8. Verification and quality gates

- Unit suites cover registry resolution, detection scoring, access precision,
  archive safety/caching, bundle merge, batch parity, filter vocabulary,
  aliases, and route contracts (`tests/unit/`).
- Playwright E2E and API integration suites cover dashboard/WebSocket flows,
  filters, exports, and streaming (`tests/e2e/`).
- The CLI usage tests pin usage text, non-zero exits, and subcommand routing.
- SonarCloud follow-ups fixed unlabelled form controls, implicit default sorts
  (`compareStrings` in `src/utils/sort.js`), `Number.parseInt`/`Number.isNaN`,
  and the exponential-backtracking access-line regex; the remaining
  path-traversal/ReDoS taint findings are documented inline as reviewed
  sinks guarded by the validation boundary and `isSafeRegex()`.

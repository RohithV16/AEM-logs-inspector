# Using AEM Log Inspector

AEM Log Inspector analyses Adobe Experience Manager log files from the command
line or from an interactive web dashboard. This guide covers the log types added
or hardened in the log-parser parity work: content-scored detection, the six
supported log families, ZIP bundles, mixed-format batches, access-log filters,
Cloud Manager integration, and explicit unsupported-format warnings.

## Quick start

Requires Node.js 18 or newer. The CLI, dashboard, and npm scripts support macOS,
Linux, and Windows (PowerShell / cmd.exe); Cloud Manager commands resolve the
npm-installed `aio` shim on every platform.

```bash
# Analyze a local log file without installing
npx aem-log-analyzer /path/to/log.log

# Start the dashboard at http://localhost:3000
npx aem-log-analyzer dashboard
```

From a local checkout:

```bash
npm install
npm start /path/to/log.log
npm run dashboard
```

## Supported log types

The parser, Cloud Manager picker, batch analyser and services share one registry
([`src/logTypes.js`](../src/logTypes.js)). Supported families:

| Log type | Typical Cloud Manager name | Content accepted |
|---|---|---|
| `error` (`aem-error`) | `aemerror` | AEM error lines (`DD.MM.YYYY HH:MM:SS[.SSS]`), Cloud Manager pod lines, HTTP-context lines, ISO-8601 lines, stack traces |
| `request` (`aem-request`) | `aemrequest` | Outbound `->` / `>` and inbound `<-` / `<` request records, classic and Cloud Manager |
| `access` (`apache-access` / `aem-access`) | `aemaccess`, `httpdaccess` | Apache common/combined/CLF, Cloud Manager access lines, X-Forwarded-For chains, `ms` / `us` / `s` timings |
| `dispatcher` (`aem-dispatcher`) | `aemdispatcher` | Classic AEM and Cloud Manager/AMS dispatcher lines, cache/filter/request records |
| `httpderror` (`httpd-error`) | `httpderror`, `httperror` | Apache 2.4 and Apache 2.2 error records |
| `cdn` (`cdn-json`) | `cdn` | JSON CDN records (TSV/unknown content is rejected with a reason) |

File names are hints, not verdicts: if a file named `error.log` contains Apache
HTTPD errors, content scoring routes it to `httpderror`. Misleading names and
low-confidence matches are reported through a warning instead of silently
rendering an empty result.

## CLI usage

### Analyze a local file

```bash
npx aem-log-analyzer /path/to/log.log
npx aem-log-analyzer analyze /path/to/log.log
```

### Analyze a ZIP bundle

Cloud Manager's **Download Logs** action returns a ZIP when you select more than
one log or more than one day. Pass the archive directly:

```bash
npx aem-log-analyzer analyze tests/fixtures/cloudmanager-bundle.zip
```

The archive is read with Node's built-in `zlib` (no system `unzip` required).
Every extractible member is detected and analysed independently; the CLI prints
the analysed/failed counts, per-file status, and merged totals. Archives are
bounded (entry count, per-entry and total uncompressed size) and zip-slip safe.
If every member fails, the CLI exits non-zero.

Example excerpt:

```text
--- Bundle Summary ---
Archive:         tests/fixtures/cloudmanager-bundle.zip
Files:           6 analysed, 0 failed
Errors:          3
Warnings:        1
Requests:        7

--- Files ---
1. author_aemerror.log — error (5 rows)
2. author_aemrequest.log — request (2 rows)
3. author_aemaccess.log — access (2 rows)
...
```

### Analyze a mixed-format file

A concatenated file containing several formats (for example an error log
followed by an access log) is detected as `mixed` and analysed record by record:

```bash
npx aem-log-analyzer analyze tests/fixtures/mixed_formats.log
```

The CLI prints a **Mixed File Summary** with the formats present and totals.
The same payload is available from `POST /api/analyze` with `logType: "mixed"`.

### Cloud Manager download and tail

Requires the Adobe I/O CLI with the Cloud Manager plugin (`aio auth:login`):

```bash
# Download and analyze logs
npx aem-log-analyzer cloudmanager analyze \
  --programId <id> \
  --environmentId <id> \
  --service author \
  --logName aemerror \
  --days 1 \
  --outputDir /path/to/output

# Stream a live log to stdout (no local cache)
npx aem-log-analyzer cloudmanager tail \
  --environmentId <id> \
  --service author \
  --logName aemerror \
  [--programId <id>]
```

Cloud Manager log options match `aio list-available-log-options`, including
author, publish, preview tiers, dispatcher logs, `aemaccess`, and `cdn`.

## Dashboard usage

Start the dashboard:

```bash
npx aem-log-analyzer dashboard
```

On supported desktops the dashboard opens automatically; set
`NO_OPEN_BROWSER=1` to suppress that. The screenshots below use the dark theme.

### 1. Analyze a log and explore events

Enter a local path (or a path to a `.log`, `.gz`, `.txt`, or `.zip` file) and
click **Analyze**. The workspace shows summary counts, level chips, raw events,
timeline and charts.

![Error log analysis in the dark dashboard](screenshots/dashboard-error-analysis.png)

### 2. Charts and trends

Use the **Charts** view for errors/warnings over time, top loggers, and
distribution charts. Clicking a chart segment drills into the filtered events.

![Charts view](screenshots/dashboard-charts.png)

### 3. Access logs get access-specific filters

Access/HTTPD access files use a dedicated filter panel: HTTP method, status,
client IP, and response-time bounds. Access timings support `ms`, `us`, and `s`
(the screenshot fixture uses X-Forwarded-For chains and Apache records).

![Access log filters](screenshots/dashboard-access-filters.png)

### 4. ZIP bundles in the dashboard

Selecting a `.zip` archive shows each extracted member with its detected type,
row count and any failure warning, alongside the merged bundle totals. This uses
the same pure-Node extraction as the CLI/API.

![ZIP bundle analysis in the dashboard](screenshots/dashboard-bundle-analysis.png)

### 5. Merge several log files in one batch

Enter two or more paths separated by commas to use the batch flow. A single
mixed-format file automatically opens the same mixed-format workspace (with the
amber detection notice instead of an error toast). A mixed
batch of all six families is merged into one workspace with per-type filter
tabs and source attribution (`sourceFile` / `sourceName`) on each event. The
same flow is exposed as `POST /api/analyze/batch`,
`POST /api/filter/batch`, and `POST /api/raw-events/batch`.

```text
tests/fixtures/author_aemerror.log,tests/fixtures/author_aemaccess.log,tests/fixtures/dispatcher_aemdispatcher.log,tests/fixtures/dispatcher_httpderror.log,tests/fixtures/author_aemrequest.log,tests/fixtures/cdn_2026-03-29.log
```

![Mixed batch analysis across six files](screenshots/dashboard-batch-analysis.png)

![Single mixed-format file in the dashboard](screenshots/dashboard-mixed-formats.png)

### 6. Cloud Manager logs and live tail

Switch **Analyze source** to **Cloud Manager** to browse programs/environments,
pick log options, download logs into the local cache, or start a live tail for
supported error logs.

![Cloud Manager panel](screenshots/dashboard-cloud-manager.png)

### 7. Unsupported formats explain themselves

If no parser matches the content, the dashboard shows the reason and sample line
count instead of an empty table. A detected file that produces no analysable
rows also carries a warning with matched/sampled counts and sample lines.

![Unsupported CDN TSV warning](screenshots/dashboard-unsupported-warning.png)

## Filters, exports and API

- Single-file and batch filters share one vocabulary: `level`/`severity`,
  `status`/`httpStatus`, `method`, `clientIp`/`ip`, `minTime`/`minResponseTime`,
  `maxTime`/`maxResponseTime`, `cache`/`cacheStatus`, `country`/`clientCountry`,
  `pod`, `farm`, `module`, `errorCode`/`code`, plus date bounds
  `from`/`startDate` and `to`/`endDate`.
- Invalid regex patterns and unreadable numeric/date bounds return an explicit
  error instead of being silently ignored.
- Exports are available as CSV, JSON, and PDF from the dashboard and the
  `/api/export/*` endpoints.

## Cross-platform notes

- **Paths:** file names are derived with Node's `path` helpers and the UI accepts
  both `/` and `\` separators; batch input accepts comma- or newline-separated
  paths. Windows drive paths (`C:\...`) are resolved by the server process.
- **Log line endings:** both LF and CRLF files parse identically; the `/api/...`
  and CLI paths are covered by the unit/E2E suites.
- **Cloud Manager CLI:** commands are launched through `cross-spawn`, which runs
  the `aio` binary directly on macOS/Linux and resolves npm's `aio.cmd` shim on
  Windows without invoking a shell.
- **Browser open:** macOS uses `open`, Windows uses `%ComSpec%`/`cmd.exe start`,
  and Linux uses `xdg-open`. Set `NO_OPEN_BROWSER=1` to disable it.
- **npm scripts:** lint and API smoke-start scripts avoid POSIX-only shell syntax
  so they run from Windows cmd/PowerShell as well.

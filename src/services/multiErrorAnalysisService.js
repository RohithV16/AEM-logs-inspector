const path = require('path');
const { nearestRank } = require('../utils/stats');
const { normalizeFilterAliases } = require('../utils/filterAliases');
const { detectLogSignature } = require('../parser');
const { resolveAnalysisTargets } = require('../utils/files');
const { buildFilterOptionsFromStats, buildCorrelationData } = require('./correlationService');
const { extractExceptionNames } = require('./errorLogService');
const { normalizeMessage } = require('../grouper');
const { parseTimestampAsUtc } = require('../utils/dates');
const { assertParsableNumericFilters } = require('../utils/filters');
const { categorizeError } = require('../categorizer');
const { compareStrings } = require('../utils/sort');
const {
  analyzeBatch,
  analyzeMergedErrorFilters: analyzeMergedErrorFiltersFromBatch,
  collectBatchEvents,
  countAndExtractBatchEntries,
  buildBatchEventMatcher
} = require('./batchAnalysisService');

function summarizeSourceTypes(sources = []) {
  return sources.reduce((acc, source) => {
    const type = source.logType || 'unknown';
    acc[type] = (acc[type] || 0) + 1;
    return acc;
  }, {});
}

/* A date bound that is present but unparseable used to be dropped by every
   batch matcher (parseTimestampAsUtc -> null -> "no bound"), so the whole
   bundle came back with success:true and a typo in `from` looked like a wide
   result set. /api/filter and /api/raw-events already fail loudly; the batch
   and export routes read the same filter vocabulary and must do the same
   (LOG-TYPES.md: "A bound that cannot be parsed is reported, not silently
   ignored"). Bounds arrive either at the top level or inside `filters`. */
function assertParsableDateBounds(body = {}) {
  const own = body.filters || {};
  const bounds = [
    [body.from, 'from date'],
    [body.to, 'to date'],
    [body.startDate, 'start date'],
    [body.endDate, 'end date'],
    [own.from, 'from date'],
    [own.to, 'to date'],
    [own.startDate, 'start date'],
    [own.endDate, 'end date']
  ];

  for (const [value, label] of bounds) {
    if (value === undefined || value === null) continue;
    if (String(value).trim() === '') continue;
    if (!parseTimestampAsUtc(value)) {
      throw new Error(`Invalid ${label}`);
    }
  }
}

function inferBatchLogType(sources = []) {
  const types = [...new Set(sources.map(source => source.logType).filter(Boolean))];
  if (!types.length) return 'error';
  if (types.length === 1) return types[0];
  return 'mixed';
}

function normalizeBatchResult(result, sources = []) {
  const batchLogType = inferBatchLogType(sources);
  return {
    ...result,
    logType: 'batch',
    mode: 'batch',
    batchLogType,
    sourceTypes: summarizeSourceTypes(sources)
  };
}

function createEmptyTypeStats() {
  return {
    methods: {},
    statuses: {},
    pods: {},
    clientIps: {},
    cacheStatuses: {},
    countries: {},
    pops: {},
    hosts: {},
    timeline: {},
    logTypes: {},
    sourceFiles: {},
    totalRequests: 0,
    totalErrors: 0,
    totalWarnings: 0,
    responseTimes: [],
    totalResponseTime: 0,
    slowRequests: 0,
    totalBytes: 0,
    cacheHits: 0,
    cacheMisses: 0,
    loggers: {},
    threads: {},
    packages: {},
    exceptions: {},
    categories: {},
    levels: {},
    farms: {},
    renderers: {},
    filterActions: {},
    modules: {},
    errorCodes: {}
  };
}

function incrementBucket(bucket, key, amount = 1) {
  if (key === null || key === undefined || key === '') return;
  bucket[key] = (bucket[key] || 0) + amount;
}

function getTimelineBucket(timeline, hour) {
  if (!hour) return null;
  if (!timeline[hour]) {
    timeline[hour] = { total: 0, requests: 0, errors: 0, warnings: 0, cacheHits: 0 };
  }
  return timeline[hour];
}

function collectTypeStats(stats, event) {
  incrementBucket(stats.logTypes, event.logType);
  incrementBucket(stats.sourceFiles, event.sourceName || event.sourceFile);

  /* Access logs are request records: /api/analyze/batch counts them through
     trackAccessEntry, so /api/filter/batch has to as well. Leaving 'access' out
     made the filtered view report totalRequests 0 for a batch of access rows
     and the access filter panel come back empty. */
  if (event.logType === 'request' || event.logType === 'access' || event.logType === 'cdn') {
    stats.totalRequests++;
    incrementBucket(stats.methods, event.method);
    incrementBucket(stats.statuses, event.status);
    if (event.logType === 'access') {
      incrementBucket(stats.clientIps, event.clientIp);
    }
    /* LOG-TYPES.md §6 promises the batch summary carries the same latency and
       transfer aggregates as the single-file summary. /api/filter/batch and
       /api/raw-events/batch never accumulated them, so the filtered summary of
       an access batch answered testRequests only and the request batch answered
       nothing at all. Same rule as analyzeRequestLog(): a record without a
       duration contributes no sample. */
    if (event.logType !== 'cdn') {
      if (Number.isFinite(event.responseTime)) {
        stats.responseTimes.push(event.responseTime);
        stats.totalResponseTime += event.responseTime;
        if (event.responseTime > 1000) stats.slowRequests++;
      }
      if (Number.isFinite(Number(event.bytes)) && Number(event.bytes) > 0) {
        stats.totalBytes += Number(event.bytes);
      }
    }
  }

  if (event.logType === 'request' || event.logType === 'access') {
    incrementBucket(stats.pods, event.thread || event.pod);
  }

  if (event.logType === 'cdn') {
    incrementBucket(stats.cacheStatuses, event.cache);
    incrementBucket(stats.countries, event.clientCountry);
    incrementBucket(stats.pops, event.pop);
    incrementBucket(stats.hosts, event.host);
    if (event.cache === 'HIT' || event.cache === 'TCP_HIT') stats.cacheHits++;
    if (event.cache === 'MISS' || event.cache === 'TCP_MISS') stats.cacheMisses++;
  }

  if (event.logType === 'error') {
    const severity = String(event.severity || event.level || '').toUpperCase();
    if (severity === 'ERROR') stats.totalErrors++;
    if (severity === 'WARN') stats.totalWarnings++;
    if (event.logger) {
      const parts = event.logger.split('.');
      const pkg = parts.length >= 2 ? parts[0] : event.logger;
      incrementBucket(stats.packages, pkg);
      incrementBucket(stats.loggers, event.logger);
    }
    if (event.thread) incrementBucket(stats.threads, event.thread);
    if (event.message || event.title) {
      const message = event.message || event.title || '';
      const exceptions = extractExceptionNames(message);
      exceptions.forEach(exc => incrementBucket(stats.exceptions, exc));
      
      if (severity === 'ERROR' || severity === 'WARN') {
        incrementBucket(stats.categories, categorizeError(message, event.logger || ''));
      }
    }
  } else if (event.logType === 'dispatcher') {
    // Log-level severity, the same definition the per-source trackers use.
    const level = String(event.level || '').toUpperCase();
    if (['ERROR', 'CRIT', 'ALERT', 'EMERG'].includes(level)) stats.totalErrors++;
    else if (level === 'WARN') stats.totalWarnings++;
    /* A dispatcher record that carries a request line is a request in
       analyzeDispatcherLog() and in the batch tracker — the admission
       ALLOW/BLOCK rows are not. Collecting only levels/farms here made
       /api/filter/batch and /api/raw-events/batch answer totalRequests 0 for a
       batch of the same rows /api/analyze/batch counts. */
    if (event.method && event.url) stats.totalRequests++;
    /* LOG-TYPES.md §6 publishes these per-type buckets and the batch matcher
       reads farm/filterAction, but the filtered summary only counted levels:
       /api/filter/batch returned farms/filterActions/renderers/cacheStatuses/
       levels as empty arrays for rows it had just counted, while /api/analyze/
       batch returned them for the same input. */
    incrementBucket(stats.levels, level);
    incrementBucket(stats.farms, event.farm);
    incrementBucket(stats.renderers, event.renderer);
    incrementBucket(stats.filterActions, String(event.filterAction || event.action || '').toUpperCase());
    incrementBucket(stats.cacheStatuses, event.cache);
  } else if (event.logType === 'httpderror') {
    const level = String(event.level || '').toLowerCase();
    if (['emerg', 'alert', 'crit', 'error'].includes(level)) stats.totalErrors++;
    else if (level === 'warn') stats.totalWarnings++;
    // Same omission as the dispatcher branch: the documented httpderror
    // buckets (modules/errorCodes/clientIps/levels) never reached the filtered
    // summary, so the chips and the matcher disagreed on the same rows.
    incrementBucket(stats.levels, level);
    incrementBucket(stats.modules, event.module);
    incrementBucket(stats.errorCodes, event.errorCode);
    incrementBucket(stats.clientIps, event.clientIp);
  }
  /* An HTTP status is not a log error. Deriving totalErrors from status >= 400
     here made /api/filter/batch invent errors for an access batch that
     /api/analyze/batch reported as 0 (4xx/5xx already show in the timeline). */

  const bucket = getTimelineBucket(stats.timeline, event.hour || (event.timestamp ? event.timestamp.substring(0, 13) : ''));
  if (!bucket) return;

  bucket.total++;
  if (event.logType === 'request' || event.logType === 'access' || event.logType === 'cdn') {
    bucket.requests++;
    if (event.status >= 400) bucket.errors++;
    if (event.logType === 'cdn' && (event.cache === 'HIT' || event.cache === 'TCP_HIT')) {
      bucket.cacheHits++;
    }
    return;
  }

  /* The dispatcher timeline counts request lines too (analyzeDispatcherLog and
     the batch trackers both do). Without this the same hour answered
     requests: 0 here and requests: 1 in the analysis. Status is not an error
     signal for a dispatcher row — severity is. */
  if (event.logType === 'dispatcher' && event.method && event.url) {
    bucket.requests++;
  }

  const severity = String(event.severity || event.level || '').toUpperCase();
  if (severity === 'ERROR') bucket.errors++;
  if (severity === 'WARN') bucket.warnings++;
}

function finalizeTypeStats(stats, batchLogType, baseSummary = {}) {
  const response = {
    timeline: stats.timeline,
    logTypes: stats.logTypes,
    sourceFiles: stats.sourceFiles,
    loggers: stats.loggers,
    threads: stats.threads,
    packages: stats.packages,
    exceptions: stats.exceptions,
    categories: Object.keys(stats.categories || {}).sort(compareStrings)
  };

  /* The single-file request/access summaries publish avg/p50/p95/p99,
     slowRequests and totalBytes; the batch summary advertised the same contract
     (LOG-TYPES.md §6) but only ever answered totalRequests. */
  const httpSummary = (summary) => {
    const sorted = [...(stats.responseTimes || [])].sort((a, b) => a - b);
    const totalTime = sorted.reduce((sum, value) => sum + value, 0);
    return {
      ...summary,
      totalRequests: stats.totalRequests,
      avgResponseTime: sorted.length ? Math.round(totalTime / sorted.length) : null,
      p50ResponseTime: nearestRank(sorted, 0.5),
      p95ResponseTime: nearestRank(sorted, 0.95),
      p99ResponseTime: nearestRank(sorted, 0.99),
      slowRequests: stats.slowRequests || 0,
      totalBytes: stats.totalBytes || 0
    };
  };

  if (batchLogType === 'request' || batchLogType === 'access') {
    response.methods = stats.methods;
    response.statuses = stats.statuses;
    response.pods = stats.pods;
    if (batchLogType === 'access') response.clientIps = stats.clientIps;
    response.summary = httpSummary(baseSummary);
  } else if (batchLogType === 'cdn') {
    const totalRequests = stats.totalRequests;
    const cacheHitRatio = totalRequests > 0 ? ((stats.cacheHits / totalRequests) * 100).toFixed(1) : '0.0';
    response.methods = stats.methods;
    response.statuses = stats.statuses;
    response.cacheStatuses = stats.cacheStatuses;
    response.countries = stats.countries;
    response.pops = stats.pops;
    response.hosts = stats.hosts;
    response.summary = {
      ...baseSummary,
      totalRequests,
      cacheHits: stats.cacheHits,
      cacheMisses: stats.cacheMisses,
      cacheHitRatio
    };
  } else if (batchLogType === 'mixed') {
    response.methods = stats.methods;
    response.statuses = stats.statuses;
    response.pods = stats.pods;
    response.clientIps = stats.clientIps;
    response.cacheStatuses = stats.cacheStatuses;
    response.countries = stats.countries;
    response.pops = stats.pops;
    response.hosts = stats.hosts;
    response.summary = httpSummary({
      ...baseSummary,
      totalErrors: stats.totalErrors,
      totalWarnings: stats.totalWarnings
    });
  } else {
    response.summary = { ...baseSummary };
  }

  return response;
}

/* Paginated routes must not trust the client's page/perPage: a negative page
   or a non-numeric perPage used to reach the extractor, which then returned no
   events with success:true and Math.ceil(total / NaN) -> null totalPages.
   /api/raw-events already clamps both; the batch page and multi-error routes
   read the same vocabulary and must report the page they actually served. */
function normalizePagination(body = {}) {
  const page = Math.max(1, Number.parseInt(body.page, 10) || 1);
  const requestedPerPage = body.perPage === undefined || body.perPage === null
    ? body.limit
    : body.perPage;
  const perPage = Math.max(1, Number.parseInt(requestedPerPage, 10) || 50);
  return { page, perPage };
}

function overlayFilters(target, overlay = {}) {
  Object.entries(overlay).forEach(([key, value]) => {
    if (value !== undefined) {
      target[key] = value;
    }
  });
  return target;
}

function buildBatchFiltersFromBody(body = {}) {
  assertParsableDateBounds(body);
  const {
    filters = {},
    advancedRules,
    search,
    level,
    logger,
    thread,
    package: pkg,
    exception,
    category,
    startDate,
    endDate,
    from,
    to,
    hourOfDay,
    severity,
    sourceFile,
    logType,
    method,
    httpStatus,
    status,
    pod,
    minResponseTime,
    maxResponseTime,
    minTime,
    maxTime,
    cache,
    clientCountry,
    country,
    pop,
    host,
    minTtfb,
    maxTtfb,
    minTtlb,
    maxTtlb,
    cacheStatus,
    clientIp,
    farm,
    renderer,
    filterAction,
    module,
    errorCode,
    code
  } = body;

  const merged = overlayFilters({ ...(filters || {}) }, {
    advancedRules,
    search,
    level,
    logger,
    thread,
    package: pkg,
    exception,
    category,
    startDate,
    endDate,
    from,
    to,
    hourOfDay,
    severity,
    sourceFile,
    logType,
    method,
    status,
    httpStatus,
    pod,
    // The export reads minTime/maxTime at the top level; accepting the same
    // aliases here keeps the table, the filtered summary and the CSV in step.
    minResponseTime: minResponseTime ?? minTime,
    maxResponseTime: maxResponseTime ?? maxTime,
    /* LOG-TYPES.md §6 publishes `cache`/`cacheStatus` as one vocabulary pair and
       the CDN payload advertises the chips under `cacheStatuses`. Only `cache`
       was forwarded, so a `cacheStatus` selection (top level or inside
       `filters`) reached the matcher empty and every row came back with
       success:true while /api/filter and /api/raw-events filtered. */
    cache,
    cacheStatus,
    country,
    clientCountry,
    /* The matcher has branches for `clientIp`, `farm` and `filterAction`, and
       the batch payload advertises `clientIps`/`farms`/`filterActions` as chips,
       but only the `filters` copy of those keys reached it: a top-level
       selection (the spelling /api/raw-events accepts) was dropped, so
       /api/filter/batch, /api/raw-events/batch and the export returned every row
       with success:true. Forward them like the other top-level filters. */
    clientIp,
    farm,
    filterAction,
    renderer,
    // Same omission as the three above: the httpderror chips (modules,
    // errorCodes) are published by the filtered summary and selected in the
    // dashboard, but only their `filters` copy reached the matcher.
    module,
    errorCode: errorCode || code,
    pop,
    host,
    minTtfb,
    maxTtfb,
    minTtlb,
    maxTtlb
  });

  /* The batch matcher compares a NaN bound against every row, so an
     unreadable `status`/`minTime` answered zero rows with success:true while
     the single-file routes returned the whole file. Report it instead, the
     same way assertParsableDateBounds() reports an unreadable date. */
  assertParsableNumericFilters(merged);
  // One precedence rule for both positions: an explicitly supplied canonical
  // value wins, whichever spelling the caller used is then populated for every
  // consumer below (IMP-11).
  return normalizeFilterAliases(merged);
}

async function resolveBatchSources(input) {
  const filePaths = resolveAnalysisTargets(input);
  const sources = [];

  /* One path is accepted so a single mixed-format file can use the same batch
     renderer, filters and paginated event endpoint as a multi-file batch. */
  if (filePaths.length < 1) {
    throw new Error('Please provide at least one log path.');
  }

  for (const filePath of filePaths) {
    /* One detection, and keep what it said about support: an unsupported member
       (LOG-TYPES §4/5) is reported by the batch payload instead of being parsed
       by the error-stream fallback. */
    const signature = await detectLogSignature(filePath);
    sources.push({
      filePath,
      logType: signature.logType,
      supported: signature.supported,
      warning: signature.unsupportedReason || ''
    });
  }

  return sources;
}

/* Members of a batch that detection could not type, in the shape the batch
   routes report them (the same report a bundle gives for a member it could not
   analyse). */
function collectUnsupportedSources(sources = []) {
  return sources
    .filter(source => source.supported === false || source.logType === 'unknown')
    .map(source => ({
      fileName: path.basename(source.filePath),
      filePath: source.filePath,
      reason: source.warning || 'Unknown log format: no supported parser matched this file.'
    }));
}

function unsupportedWarnings(unsupportedSources = []) {
  return unsupportedSources.map(source => `${source.fileName}: ${source.reason}`);
}

async function resolveMultiErrorSources(input) {
  const sources = await resolveBatchSources(input);

  for (const source of sources) {
    if (source.logType !== 'error') {
      throw new Error(`Multi-error analysis supports error logs only. Invalid file: ${path.basename(source.filePath)}`);
    }
  }

  return sources;
}

async function resolveBatchTargets(input) {
  const sources = await resolveBatchSources(input);
  return sources.map(source => source.filePath);
}

async function resolveMultiErrorTargets(input) {
  const sources = await resolveMultiErrorSources(input);
  return sources.map(source => source.filePath);
}

async function analyzeLogBatch(input, filters = {}, onProgress) {
  const sources = await resolveBatchSources(input);
  const result = await analyzeBatch(sources, filters, onProgress);
  return normalizeBatchResult(result, sources);
}

async function analyzeMultiError(input, filters = {}, onProgress) {
  const sources = await resolveMultiErrorSources(input);
  const result = await analyzeBatch(sources, filters, onProgress);

  return {
    ...normalizeBatchResult(result, sources),
    logType: 'multi-error',
    batchLogType: 'error'
  };
}

async function collectBatchAnalysisEvents(input, filters = {}, options = {}) {
  const sources = await resolveBatchSources(input);
  return collectBatchEvents(sources, filters, options);
}

async function collectMultiErrorEvents(input, filters = {}, options = {}) {
  const sources = await resolveMultiErrorSources(input);
  return collectBatchEvents(sources, filters, options);
}

async function countAndExtractLogBatchEntries(input, filters = {}, page = 1, pageSize = 50) {
  const sources = await resolveBatchSources(input);
  return countAndExtractBatchEntries(sources, filters, page, pageSize);
}

async function countAndExtractMultiErrorEntries(input, filters = {}, page = 1, pageSize = 50) {
  const sources = await resolveMultiErrorSources(input);
  return countAndExtractBatchEntries(sources, filters, page, pageSize);
}

async function analyzeMergedErrorFilters(input, filters = {}) {
  const sources = await resolveMultiErrorSources(input);
  return analyzeMergedErrorFiltersFromBatch(sources, filters);
}

async function analyzeLogBatchFilters(input, filters = {}) {
  const sources = await resolveBatchSources(input);
  const batchLogType = inferBatchLogType(sources);
  const unsupportedSources = collectUnsupportedSources(sources);

  if (batchLogType === 'error') {
    const result = await analyzeMergedErrorFiltersFromBatch(sources, filters);
    return {
      ...result,
      /* LOG-TYPES.md §6: a member of the batch that detection could not type is
         counted by summary.failedFiles on every batch route, like a bundle
         counts the members it could not analyse. The analysis payload did; this
         one left summary without the key, so a client counting failed members
         read `undefined` here and `0` on /api/analyze/batch for the same clean
         batch. */
      summary: { ...result.summary, failedFiles: unsupportedSources.length },
      logType: 'batch',
      mode: 'batch',
      batchLogType,
      sourceTypes: summarizeSourceTypes(sources),
      unsupportedSources,
      warnings: unsupportedWarnings(unsupportedSources)
    };
  }

  const events = await collectBatchEvents(sources, filters, { includeStackTrace: true });
  const stats = createEmptyTypeStats();
  events.forEach(event => collectTypeStats(stats, event));
  const summary = {
    totalFiles: sources.length,
    totalEvents: events.length,
    totalRequests: stats.totalRequests,
    totalErrors: stats.totalErrors,
    totalWarnings: stats.totalWarnings,
    failedFiles: unsupportedSources.length
  };

  return {
    success: true,
    logType: 'batch',
    mode: 'batch',
    batchLogType,
    sourceTypes: summarizeSourceTypes(sources),
    results: [],
    filterOptions: buildFilterOptionsFromStats(stats, batchLogType),
    unsupportedSources,
    warnings: unsupportedWarnings(unsupportedSources),
    ...finalizeTypeStats(stats, batchLogType, summary)
  };
}

async function getLogBatchPage(input, body = {}) {
  const sources = await resolveBatchSources(input);
  const filters = buildBatchFiltersFromBody(body);
  const { page, perPage } = normalizePagination(body);
  const batchLogType = inferBatchLogType(sources);
  const unsupportedSources = collectUnsupportedSources(sources);

  const pageResult = await countAndExtractBatchEntries(sources, filters, page, perPage, {
    // Same contract as the single-file page and /raw-events/multi-error: the
    // tabs keep the counts for every level while the table pages the selected one.
    baseLevelCounts: true
  });
  
  /* Optimization: Re-collect non-error specific stats and correlation only if it's a mixed/request/cdn batch,
     otherwise countAndExtractBatchEntries already provided error stats. */
  let stats = null;
  let correlation = null;
  
  const allEvents = await collectBatchEvents(sources, filters, { includeStackTrace: true });
  
  if (batchLogType !== 'error') {
    stats = createEmptyTypeStats();
    allEvents.forEach(event => collectTypeStats(stats, event));
  }
  
  if (batchLogType === 'error' || batchLogType === 'mixed') {
    const { buildCorrelationData } = require('./correlationService');
    correlation = buildCorrelationData(allEvents);
  }

  const baseResponse = {
    success: true,
    logType: 'batch',
    mode: 'batch',
    batchLogType,
    sourceTypes: summarizeSourceTypes(sources),
    ...pageResult,
    total: pageResult.total,
    page,
    perPage,
    totalPages: Math.ceil(pageResult.total / perPage),
    events: pageResult.entries,
    levelCounts: pageResult.levelCounts,
    correlation,
    unsupportedSources,
    warnings: unsupportedWarnings(unsupportedSources)
  };

  if (stats) {
    return {
      ...baseResponse,
      filterOptions: buildFilterOptionsFromStats(stats, batchLogType),
      ...finalizeTypeStats(stats, batchLogType, {
        totalFiles: sources.length,
        totalEvents: pageResult.total,
        totalRequests: stats.totalRequests,
        totalErrors: stats.totalErrors,
        totalWarnings: stats.totalWarnings,
        /* LOG-TYPES.md §6: the same count the analysis and filter payloads
           publish, so a client reading summary.failedFiles on the paged batch
           does not read `undefined` for a batch it was told had a warning. */
        failedFiles: unsupportedSources.length
      })
    };
  }

  return baseResponse;
}

module.exports = {
  analyzeLogBatch,
  analyzeLogBatchFilters,
  collectBatchAnalysisEvents,
  countAndExtractLogBatchEntries,
  getLogBatchPage,
  buildBatchFiltersFromBody,
  assertParsableDateBounds,
  normalizePagination,
  buildMultiErrorEventMatcher: buildBatchEventMatcher,
  analyzeMultiError,
  analyzeMergedErrorFilters,
  collectMultiErrorEvents,
  countAndExtractMultiErrorEntries,
  resolveBatchTargets,
  resolveBatchSources,
  resolveMultiErrorTargets,
  resolveMultiErrorSources
};

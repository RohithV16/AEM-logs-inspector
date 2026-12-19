const path = require('path');
const {
  detectLogSignature,
  createLogStream,
  createRequestLogStream,
  createAccessLogStream,
  createCDNLogStream,
  createDispatcherLogStream,
  createHttpdErrorLogStream
} = require('../parser');
const { listLogTypes } = require('../logTypes');
const { resolveAnalysisTargets } = require('../utils/files');
const { buildAdvancedMatcher } = require('./searchBuilder');
const { toNumericBound } = require('../utils/filters');
const { parseTimestampAsUtc } = require('../utils/dates');
const { assertParsableNumericFilters } = require('../utils/filters');
const { nearestRank } = require('../utils/stats');
const { buildCorrelationData, normalizeCorrelationEvent, getTimestampValue, getHourBucket, buildFilterOptionsFromStats } = require('./correlationService');
const { normalizeMessage } = require('../grouper');
const { extractExceptionNames } = require('./errorLogService');
const { categorizeError } = require('../categorizer');
const { compareStrings } = require('../utils/sort');

function normalizeBatchTargets(input) {
  if (Array.isArray(input) && input.every(item => item && typeof item === 'object' && item.filePath)) {
    /* A caller that already ran detectLogSignature (resolveBatchSources does)
       passes supported/warning along so the batch does not read the file a
       second time just to learn why a member was unsupported. */
    return input.map(item => ({
      filePath: item.filePath,
      logType: item.logType || null,
      supported: item.supported,
      warning: item.warning
    }));
  }

  return resolveAnalysisTargets(input).map(filePath => ({ filePath, logType: null }));
}

function cleanLoggerName(logger) {
  if (!logger) return '';
  return String(logger).replace(/^(?:sling-default-\d+-|qtp\d+-\d+-|oak-repository-executor-\d+-|\[[^\]]+\]\s+)/, '');
}

/* One stream factory per supported type. Keeping this map in step with the rest of
   the pipeline is what the registry is for: before, any type other than request or
   CDN silently fell through to the AEM error parser and contributed zero events. */
const ENTRY_STREAM_FACTORIES = {
  request: createRequestLogStream,
  access: createAccessLogStream,
  cdn: createCDNLogStream,
  dispatcher: createDispatcherLogStream,
  httpderror: createHttpdErrorLogStream
};

function createEntryStream(filePath, logType) {
  const factory = ENTRY_STREAM_FACTORIES[logType];
  if (factory) return factory(filePath);
  return createLogStream(filePath, { levels: 'all' });
}

function createSourceTracker(filePath, logType) {
  return {
    filePath,
    fileName: path.basename(filePath),
    logType,
    matchedEvents: 0,
    totalErrors: 0,
    totalWarnings: 0,
    totalRequests: 0,
    // Access latency accumulates per source. Without these a batch had no
    // latency at all: the same access file reported avg/p95 through
    // /api/analyze and nothing through /api/analyze/batch.
    totalResponseTime: 0,
    responseTimes: [],
    slowRequests: 0,
    totalBytes: 0,
    uniqueErrorMessages: new Set(),
    uniqueWarningMessages: new Set(),
    groupedErrors: {},
    timeline: {},
    methods: {},
    statuses: {},
    pods: {},
    urls: {},
    cacheStatuses: {},
    countries: {},
    pops: {},
    hosts: {},
    // Dispatcher / Apache fields. Tracked per source so a mixed batch can report
    // "which farm blocked what" instead of forcing every type through the error
    // aggregator.
    farms: {},
    renderers: {},
    filterActions: {},
    modules: {},
    errorCodes: {},
    clientIps: {},
    levels: {},
    loggers: {},
    threads: {},
    packages: {},
    exceptions: {}
  };
}

function derivePackageGroup(logger) {
  if (!logger) return null;
  const clean = cleanLoggerName(logger);
  const parts = clean.split('.');
  if (parts.length >= 3) {
    return parts.slice(0, 3).join('.');
  }
  if (parts.length >= 2) {
    return parts.slice(0, 2).join('.');
  }
  return parts[0];
}

function incrementTimelineBucket(timeline, hour, fields) {
  if (!hour) return;
  if (!timeline[hour]) timeline[hour] = {};
  Object.entries(fields).forEach(([key, value]) => {
    timeline[hour][key] = (timeline[hour][key] || 0) + value;
  });
}

/* The hourly axis is the wall clock written in the line, not the instant that
   text resolves to. The access parser rewrites `timestamp` to UTC ISO and keeps
   the original CLF in `rawTimestamp`; bucketing a tracker on `timestamp` put a
   `+0200` row written at 11:32 in hour 09 of the per-source timeline while the
   merged timeline, heatmap and correlation stream (which read rawTimestamp)
   put it in hour 11. One file then reported two hourly axes. */
function entryHour(entry) {
  return getHourBucket(entry.rawTimestamp || entry.timestamp);
}

function trackErrorEntry(tracker, entry) {
  if (entry.logger) {
    tracker.loggers[entry.logger] = (tracker.loggers[entry.logger] || 0) + 1;
    const pkg = derivePackageGroup(entry.logger);
    if (pkg) {
      tracker.packages[pkg] = (tracker.packages[pkg] || 0) + 1;
    }
  }

  if (entry.instanceId) {
    tracker.pods[entry.instanceId] = (tracker.pods[entry.instanceId] || 0) + 1;
  }

  if (entry.level === 'ERROR') {
    tracker.totalErrors++;
    tracker.uniqueErrorMessages.add(normalizeMessage(entry.message || ''));
  } else if (entry.level === 'WARN') {
    tracker.totalWarnings++;
    tracker.uniqueWarningMessages.add(normalizeMessage(entry.message || ''));
  }
  if (entry.thread) {
    tracker.threads[entry.thread] = (tracker.threads[entry.thread] || 0) + 1;
  }
  if (entry.message) {
    const exceptions = extractExceptionNames(entry.message);
    exceptions.forEach(exc => {
      tracker.exceptions[exc] = (tracker.exceptions[exc] || 0) + 1;
    });
  }

  if (entry.level === 'ERROR' || entry.level === 'WARN') {
    const normalized = normalizeMessage(entry.message || '');
    const key = `${entry.level}:${normalized}`;
    if (!tracker.groupedErrors[key]) {
      tracker.groupedErrors[key] = {
        level: entry.level,
        message: normalized,
        count: 0,
        firstOccurrence: entry.timestamp,
        category: categorizeError(entry.message || '', entry.logger || '')
      };
    }
    tracker.groupedErrors[key].count++;
  }

  if (entry.timestamp) {
    const hour = entryHour(entry);
    incrementTimelineBucket(tracker.timeline, hour, {
      total: 1,
      ERROR: entry.level === 'ERROR' ? 1 : 0,
      WARN: entry.level === 'WARN' ? 1 : 0
    });
  }
}

/* Latency and size belong to the record, not to its status, and a record with no
   timing column must not contribute a sample — counting it as 0 ms made a file
   without timings report "0 ms p50" as if it had measured one. Request and
   access records both carry these fields; the request tracker used to ignore
   them, so a batch of request logs had no latency while the single-file summary
   published avg/p50/p95/p99, slowRequests and totalBytes. */
function trackHttpTiming(tracker, entry) {
  if (Number.isFinite(entry.responseTime)) {
    tracker.responseTimes.push(entry.responseTime);
    tracker.totalResponseTime += entry.responseTime;
    if (entry.responseTime > 1000) tracker.slowRequests++;
  }
  if (Number.isFinite(Number(entry.bytes)) && Number(entry.bytes) > 0) {
    tracker.totalBytes += Number(entry.bytes);
  }
}

function trackRequestEntry(tracker, entry) {
  tracker.totalRequests++;

  if (entry.method) {
    tracker.methods[entry.method] = (tracker.methods[entry.method] || 0) + 1;
  }
  if (entry.status) {
    tracker.statuses[entry.status] = (tracker.statuses[entry.status] || 0) + 1;
  }
  if (entry.pod) {
    tracker.pods[entry.pod] = (tracker.pods[entry.pod] || 0) + 1;
  }
  if (entry.url) {
    const urlKey = entry.url.split('?')[0];
    tracker.urls[urlKey] = (tracker.urls[urlKey] || 0) + 1;
  }

  trackHttpTiming(tracker, entry);

  if (entry.timestamp) {
    const hour = entryHour(entry);
    incrementTimelineBucket(tracker.timeline, hour, {
      requests: 1,
      errors: entry.status >= 400 ? 1 : 0,
      slow: entry.responseTime > 1000 ? 1 : 0
    });
  }
}

function trackCDNEntry(tracker, entry) {
  tracker.totalRequests++;

  if (entry.method) {
    tracker.methods[entry.method] = (tracker.methods[entry.method] || 0) + 1;
  }
  if (entry.status) {
    tracker.statuses[entry.status] = (tracker.statuses[entry.status] || 0) + 1;
  }
  if (entry.cache) {
    tracker.cacheStatuses[entry.cache] = (tracker.cacheStatuses[entry.cache] || 0) + 1;
  }
  if (entry.clientCountry) {
    tracker.countries[entry.clientCountry] = (tracker.countries[entry.clientCountry] || 0) + 1;
  }
  if (entry.pop) {
    tracker.pops[entry.pop] = (tracker.pops[entry.pop] || 0) + 1;
  }
  if (entry.host) {
    tracker.hosts[entry.host] = (tracker.hosts[entry.host] || 0) + 1;
  }

  if (entry.timestamp) {
    const hour = entryHour(entry);
    incrementTimelineBucket(tracker.timeline, hour, {
      requests: 1,
      errors: entry.status >= 400 ? 1 : 0,
      cacheHits: entry.cache === 'HIT' ? 1 : 0
    });
  }
}

function trackAccessEntry(tracker, entry) {
  tracker.totalRequests++;

  if (entry.method) {
    tracker.methods[entry.method] = (tracker.methods[entry.method] || 0) + 1;
  }
  if (entry.status) {
    tracker.statuses[entry.status] = (tracker.statuses[entry.status] || 0) + 1;
  }
  if (entry.clientIp) {
    tracker.clientIps[entry.clientIp] = (tracker.clientIps[entry.clientIp] || 0) + 1;
  }
  if (entry.url) {
    const urlKey = entry.url.split('?')[0];
    tracker.urls[urlKey] = (tracker.urls[urlKey] || 0) + 1;
  }

  trackHttpTiming(tracker, entry);

  if (entry.timestamp) {
    const hour = entryHour(entry);
    incrementTimelineBucket(tracker.timeline, hour, {
      requests: 1,
      errors: entry.status >= 400 ? 1 : 0,
      slow: entry.responseTime > 1000 ? 1 : 0
    });
  }
}

function trackDispatcherEntry(tracker, entry) {
  const level = String(entry.level || '').toUpperCase();
  /* The per-source timeline counts `requests: entry.url ? 1 : 0` and
     analyzeDispatcherLog() reports `totalRequests` for every record that carries
     a method and URL, but the batch tracker never incremented it: a batch of the
     same dispatcher file reported `totalRequests: 0` next to four events and a
     timeline bucket saying `requests: 1`. Admission/filter records (`ALLOW` /
     `BLOCK`, no request line) must not count, exactly as in the single-file
     summary. */
  if (entry.method && entry.url) {
    tracker.totalRequests++;
  }
  /* totalErrors/totalWarnings counted these records but never registered their
     messages, so a dispatcher-only batch reported "1 error, 0 unique" while the
     merged summary of the same events said 1 distinct message. The unique sets
     are what the batch summary and the alerts thresholds read. */
  if (level === 'ERROR') {
    tracker.totalErrors++;
    if (entry.message) tracker.uniqueErrorMessages.add(normalizeMessage(entry.message));
  }
  if (level === 'WARN') {
    tracker.totalWarnings++;
    if (entry.message) tracker.uniqueWarningMessages.add(normalizeMessage(entry.message));
  }
  if (level) tracker.levels[level] = (tracker.levels[level] || 0) + 1;

  if (entry.farm) {
    tracker.farms[entry.farm] = (tracker.farms[entry.farm] || 0) + 1;
  }
  if (entry.renderer) {
    tracker.renderers[entry.renderer] = (tracker.renderers[entry.renderer] || 0) + 1;
  }
  if (entry.filterAction || entry.action) {
    const action = String(entry.filterAction || entry.action).toUpperCase();
    tracker.filterActions[action] = (tracker.filterActions[action] || 0) + 1;
  }
  if (entry.cache) {
    tracker.cacheStatuses[entry.cache] = (tracker.cacheStatuses[entry.cache] || 0) + 1;
  }
  if (entry.url) {
    tracker.urls[entry.url] = (tracker.urls[entry.url] || 0) + 1;
  }

  if (entry.timestamp) {
    const hour = entryHour(entry);
    incrementTimelineBucket(tracker.timeline, hour, {
      total: 1,
      requests: entry.url ? 1 : 0,
      ERROR: level === 'ERROR' ? 1 : 0,
      WARN: level === 'WARN' ? 1 : 0
    });
  }
}

function trackHttpdErrorEntry(tracker, entry) {
  const level = String(entry.level || '').toLowerCase();
  const isError = ['emerg', 'alert', 'crit', 'error'].includes(level);
  const isWarn = level === 'warn';
  // Same omission as the dispatcher tracker: the count was incremented but the
  // message never reached the unique set, so batches mixing an Apache error log
  // with the AEM error log undercounted uniqueErrors (and never tripped the
  // alerts threshold).
  if (isError) {
    tracker.totalErrors++;
    if (entry.message) tracker.uniqueErrorMessages.add(normalizeMessage(entry.message));
  }
  if (isWarn) {
    tracker.totalWarnings++;
    if (entry.message) tracker.uniqueWarningMessages.add(normalizeMessage(entry.message));
  }
  if (level) tracker.levels[level] = (tracker.levels[level] || 0) + 1;

  if (entry.module) {
    tracker.modules[entry.module] = (tracker.modules[entry.module] || 0) + 1;
  }
  if (entry.errorCode) {
    tracker.errorCodes[entry.errorCode] = (tracker.errorCodes[entry.errorCode] || 0) + 1;
  }
  if (entry.clientIp) {
    tracker.clientIps[entry.clientIp] = (tracker.clientIps[entry.clientIp] || 0) + 1;
  }

  if ((isError || isWarn) && entry.message) {
    const normalized = normalizeMessage(entry.message);
    const key = `${isError ? 'ERROR' : 'WARN'}:${normalized}`;
    if (!tracker.groupedErrors[key]) {
      tracker.groupedErrors[key] = {
        level: isError ? 'ERROR' : 'WARN',
        message: normalized,
        count: 0,
        firstOccurrence: entry.timestamp,
        category: categorizeError(entry.message, entry.module || '')
      };
    }
    tracker.groupedErrors[key].count++;
  }

  if (entry.timestamp) {
    const hour = entryHour(entry);
    incrementTimelineBucket(tracker.timeline, hour, {
      total: 1,
      ERROR: isError ? 1 : 0,
      WARN: isWarn ? 1 : 0
    });
  }
}

function trackSourceEntry(tracker, entry) {
  if (tracker.logType === 'request') {
    trackRequestEntry(tracker, entry);
    return;
  }

  if (tracker.logType === 'access') {
    trackAccessEntry(tracker, entry);
    return;
  }

  if (tracker.logType === 'cdn') {
    trackCDNEntry(tracker, entry);
    return;
  }

  if (tracker.logType === 'dispatcher') {
    trackDispatcherEntry(tracker, entry);
    return;
  }

  if (tracker.logType === 'httpderror') {
    trackHttpdErrorEntry(tracker, entry);
    return;
  }

  trackErrorEntry(tracker, entry);
}

function createSourceSummary(tracker) {
  const summary = {
    totalErrors: tracker.totalErrors,
    totalWarnings: tracker.totalWarnings,
    totalRequests: tracker.totalRequests,
    uniqueErrors: tracker.uniqueErrorMessages.size,
    uniqueWarnings: tracker.uniqueWarningMessages.size,
    totalEvents: tracker.matchedEvents
  };

  // Request and access logs answer the same questions as their single-file
  // views: latency distribution and transfer size. Absent timing stays null
  // instead of 0 so a file without a timing column is not reported as "0 ms".
  if (tracker.logType === 'access' || tracker.logType === 'request') {
    const sorted = [...tracker.responseTimes].sort((a, b) => a - b);
    summary.avgResponseTime = sorted.length ? Math.round(tracker.totalResponseTime / sorted.length) : null;
    summary.p50ResponseTime = nearestRank(sorted, 0.5);
    summary.p95ResponseTime = nearestRank(sorted, 0.95);
    summary.p99ResponseTime = nearestRank(sorted, 0.99);
    summary.slowRequests = tracker.slowRequests;
    summary.totalBytes = tracker.totalBytes;
  }

  return {
    filePath: tracker.filePath,
    fileName: tracker.fileName,
    logType: tracker.logType,
    eventCount: tracker.matchedEvents,
    summary,
    topResults: Object.values(tracker.groupedErrors)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5),
    timeline: tracker.timeline
  };
}

function createEmptyMergedErrorStats() {
  return {
    levelCounts: { ALL: 0, ERROR: 0, WARN: 0, INFO: 0, DEBUG: 0 },
    loggers: {},
    threads: {},
    pods: {},
    packages: {},
    exceptions: {},
    packageThreads: {},
    packageExceptions: {},
    categories: {},
    timeline: {},
    hourlyHeatmap: {
      heatmap: {},
      days: new Set()
    },
    summary: {
      totalErrors: 0,
      totalWarnings: 0,
      uniqueErrors: new Set(),
      uniqueWarnings: new Set(),
      totalEvents: 0
    }
  };
}

function addMergedCount(bucket, key, amount = 1) {
  if (!key) return;
  bucket[key] = (bucket[key] || 0) + amount;
}

function collectMergedErrorStats(stats, event) {
  const level = String(event.level || event.severity || '').toUpperCase();
  const message = event.message || event.title || '';
  const logger = event.logger || '';
  const thread = event.thread || '';
  const pkg = derivePackageGroup(logger);

  if (level && stats.levelCounts[level] !== undefined) {
    stats.levelCounts[level]++;
  }
  stats.levelCounts.ALL++;
  stats.summary.totalEvents++;

  if (level === 'ERROR') {
    stats.summary.totalErrors++;
    stats.summary.uniqueErrors.add(normalizeMessage(message));
  } else if (level === 'WARN') {
    stats.summary.totalWarnings++;
    stats.summary.uniqueWarnings.add(normalizeMessage(message));
  }

  if (logger) {
    addMergedCount(stats.loggers, logger);
    if (pkg) addMergedCount(stats.packages, pkg);
  }

  /* normalizeCorrelationEvent stores the bracket token as `pod` (from
     entry.instanceId) and never sets instanceId, so reading instanceId here left
     the payload's `pods` bucket empty while filterOptions.pods advertised the
     same pod and the dashboard rendered it with no count. Keyed on `pod` it
     matches errorLogService's per-file bucket. */
  const pod = event.pod || event.instanceId || '';
  const packageToken = pod || thread;
  if (packageToken) {
    if (thread) addMergedCount(stats.threads, thread);
    if (pkg) {
      if (!stats.packageThreads[pkg]) stats.packageThreads[pkg] = {};
      addMergedCount(stats.packageThreads[pkg], packageToken);
    }
  }

  if (pod) {
    addMergedCount(stats.pods, pod);
  }

  const exceptionNames = [
    ...extractExceptionNames(message),
    ...extractExceptionNames(event.stackTrace)
  ];
  [...new Set(exceptionNames)].forEach((exceptionName) => {
    addMergedCount(stats.exceptions, exceptionName);
    if (pkg) {
      if (!stats.packageExceptions[pkg]) stats.packageExceptions[pkg] = {};
      addMergedCount(stats.packageExceptions[pkg], exceptionName);
    }
  });

  if (level === 'ERROR' || level === 'WARN') {
    addMergedCount(stats.categories, categorizeError(message, logger));
  }

  const hourKey = event.hour || getHourBucket(event.timestamp);
  if (hourKey) {
    if (!stats.timeline[hourKey]) stats.timeline[hourKey] = { ERROR: 0, WARN: 0, total: 0 };
    stats.timeline[hourKey].total++;
    if (level === 'ERROR') stats.timeline[hourKey].ERROR++;
    if (level === 'WARN') stats.timeline[hourKey].WARN++;

    const date = hourKey.slice(0, 10);
    const hourNumber = Number(hourKey.slice(-2));
    stats.hourlyHeatmap.days.add(date);
    if (!Number.isNaN(hourNumber)) {
      if (!stats.hourlyHeatmap.heatmap[hourNumber]) stats.hourlyHeatmap.heatmap[hourNumber] = {};
      stats.hourlyHeatmap.heatmap[hourNumber][date] = (stats.hourlyHeatmap.heatmap[hourNumber][date] || 0) + 1;
    }
  }
}

function finalizeMergedErrorStats(stats) {
  return {
    levelCounts: { ...stats.levelCounts },
    loggers: stats.loggers,
    threads: stats.threads,
    pods: stats.pods,
    packages: stats.packages,
    exceptions: stats.exceptions,
    packageThreads: stats.packageThreads,
    packageExceptions: stats.packageExceptions,
    categories: Object.keys(stats.categories || {}).sort(compareStrings),

    timeline: stats.timeline,
    hourlyHeatmap: {
      heatmap: stats.hourlyHeatmap.heatmap,
      days: Array.from(stats.hourlyHeatmap.days).sort(compareStrings)
    },
    summary: {
      totalErrors: stats.summary.totalErrors,
      totalWarnings: stats.summary.totalWarnings,
      uniqueErrors: stats.summary.uniqueErrors.size,
      uniqueWarnings: stats.summary.uniqueWarnings.size,
      totalEvents: stats.summary.totalEvents
    }
  };
}

function buildSearchText(event) {
  // Deliberately excludes sourceName/sourceFile: a batch search for a fragment
  // that only occurs in a file name returned every event of that file (and the
  // export repeated them), while the single-file endpoint searches content.
  return [
    event.timestamp,
    event.severity,
    event.logType,
    event.title,
    event.message,
    event.logger,
    event.thread,
    event.method,
    event.url,
    event.status,
    event.responseTime,
    event.cache,
    event.clientIp,
    event.clientCountry,
    event.clientRegion,
    event.pop,
    event.host,
    event.requestId,
    event.userAgent,
    event.aemEnvKind,
    event.aemTenant,
    event.contentType,
    event.rules,
    event.alerts,
    event.stackTrace,
    // Apache error rows carry their module and error code outside the message
    // ("[proxy:error] ... AH00898: …"). The single-file httpderror search reads
    // entry.errorCode and the raw line, so a code the table displays matched
    // there and returned nothing here — and in the batch CSV.
    event.module,
    event.errorCode,
    // A batch row carries the Cloud Manager instance id in `pod` (the summary
    // publishes it as a chip and the row's JSON pane renders it), and the
    // single-file httpderror search reaches the same text through the raw line.
    // The other identifiers (`clientIp`, `host`, `pop`, `requestId`) were
    // already searched, so a pod search returned no rows with success:true
    // while the single-file view matched them.
    event.pod
  ]
    .filter(value => value !== null && value !== undefined && value !== '')
    .join(' ')
    .toLowerCase();
}

function matchesFilterText(actualValue, filterValue) {
  if (!filterValue) return true;
  const values = Array.isArray(filterValue) ? filterValue : [filterValue];
  const actualText = String(actualValue || '');

  return values.some((value) => {
    const pattern = String(value || '').trim();
    if (!pattern) return false;
    if (actualText === pattern || actualText.includes(pattern)) return true;
    try {
      return new RegExp(pattern, 'i').test(actualText);
    } catch {
      return false;
    }
  });
}

function buildBatchEventMatcher(filters = {}) {
  const advancedMatcher = buildAdvancedMatcher(filters.advancedRules || []);
  const search = String(filters.search || '').trim().toLowerCase();
  const level = String(filters.level || filters.severity || '').trim().toUpperCase();
  const logger = filters.logger;
  const thread = filters.thread;
  const exception = String(filters.exception || '').trim();
  const category = String(filters.category || '').trim();
  const startDate = filters.startDate || filters.from || '';
  const endDate = filters.endDate || filters.to || '';
  const pkg = Array.isArray(filters.package) ? filters.package : (filters.package ? [filters.package] : []);
  /* 0 is a real hour, so presence is tested against the raw value: `hourOfDay &&`
     treated 0 as "no filter" and returned every row. The canonical bucket and
     the dashboard both spell the hour zero-padded, so "05" has to mean hour 5. */
  const hourOfDayRaw = filters.hourOfDay;
  const hourOfDayPresent = hourOfDayRaw !== undefined && hourOfDayRaw !== null && String(hourOfDayRaw).trim() !== '';
  const hourOfDay = hourOfDayPresent ? Number(String(hourOfDayRaw).trim()) : null;
  const logType = String(filters.logType || '').trim();
  const sourceFile = String(filters.sourceFile || '').trim();
  const method = String(filters.method || '').trim();
  /* LOG-TYPES.md §6 publishes `status`/`httpStatus` and `country`/`clientCountry`
     as one vocabulary, and the dashboard sends the pair either at the top level
     or inside `filters`. buildBatchFiltersFromBody() rewrites only the top-level
     spelling, so a nested alias reached the matcher as an unknown key and the
     batch answered every row with success:true while /api/filter (which
     normalises inside `filters`) and the canonical spelling filtered. Read both
     spellings here, like the existing minTime/cacheStatus/code aliases: every
     batch route goes through this matcher. */
  const statusRaw = filters.status !== undefined && filters.status !== null && String(filters.status).trim() !== ''
    ? filters.status
    : filters.httpStatus;
  const status = toNumericBound(statusRaw);
  const pod = String(filters.pod || '').trim();
  const clientIp = String(filters.clientIp || '').trim();
  const farm = String(filters.farm || '').trim();
  const renderer = String(filters.renderer || '').trim();
  const filterAction = String(filters.filterAction || '').trim();
  /* filterOptions advertises the httpderror `modules`/`errorCodes` buckets
     (LOG-TYPES.md §6) and the dashboard's batch panel populates the module and
     error-code selects from them, but the matcher had no branch for either key
     — nor for the `code` alias the panel also sends — so any selection came
     back with every row and success:true. The single-file view
     (buildHttpdErrorFilter) compares module case-insensitively and the code
     case-insensitively, with "all" meaning no filter; do the same here. */
  const module = String(filters.module || '').trim();
  const errorCode = String(filters.errorCode || filters.code || '').trim();
  const cache = String(filters.cache || filters.cacheStatus || '').trim();
  const country = String(filters.country || filters.clientCountry || '').trim();
  const pop = String(filters.pop || '').trim();
  const host = String(filters.host || '').trim();
  /* Presence, not truthiness, decides a numeric bound, and a blank spelling
     ("  ") means "no bound" on every other route: utils/filters.isParsableNumber
     trims (so assertParsableNumericFilters accepts it as "no bound") and the
     single-file buildRequestFilter/buildCDNFilter read the bound through
     toNumericBound. This matcher tested `!== ''`, so a spaces-only maxTime
     reached Number() as 0 and the batch answered only the 0 ms rows while
     /api/filter answered the whole file — the same request, two verdicts. */
  const minResponseTime = toNumericBound(filters.minResponseTime ?? filters.minTime);
  const maxResponseTime = toNumericBound(filters.maxResponseTime ?? filters.maxTime);
  const minTtfb = toNumericBound(filters.minTtfb);
  const maxTtfb = toNumericBound(filters.maxTtfb);
  const minTtlb = toNumericBound(filters.minTtlb);
  const maxTtlb = toNumericBound(filters.maxTtlb);

  return (event) => {
    if (!advancedMatcher(event)) return false;
    const eventLevel = String(event.level || event.severity || '').toUpperCase();
    if (level && level !== 'ALL' && eventLevel !== level) return false;
    if (startDate) {
      // Zone-less ISO is UTC everywhere else in the pipeline, and the dashboard
      // sends exactly that shape ("YYYY-MM-DDTHH:mm"). Reading it with new Date
      // made the bound host-local, so batch/export disagreed with /api/filter.
      const start = parseTimestampAsUtc(startDate);
      if (start && getTimestampValue(event.timestamp) < start.getTime()) return false;
    }
    if (endDate) {
      const end = parseTimestampAsUtc(endDate);
      if (end && getTimestampValue(event.timestamp) > end.getTime()) return false;
    }
    if (!matchesFilterText(event.logger, logger)) return false;
    if (!matchesFilterText(event.thread, thread)) return false;
    if (exception) {
      const text = `${event.message || ''} ${event.stackTrace || ''}`.toLowerCase();
      const exceptionMatch = [event.message, event.stackTrace]
        .flatMap(value => extractExceptionNames(value))
        .some(name => {
          const lower = name.toLowerCase();
          const simple = name.split('.').pop().toLowerCase();
          const filterLower = exception.toLowerCase();
          return lower === filterLower || simple === filterLower || lower.includes(filterLower) || text.includes(filterLower);
        });
      if (!exceptionMatch && !text.includes(exception.toLowerCase())) return false;
    }
    if (category) {
      const entryCategory = categorizeError(event.message || event.title || '', event.logger || '');
      if (entryCategory !== category) return false;
    }
    if (pkg.length > 0) {
      if (!event.logger) return false;
      const matches = pkg.some(p => {
        if (event.logger === p || event.logger.startsWith(p + '.')) return true;
        return false;
      });
      if (!matches) return false;
    }
    if (hourOfDay !== null) {
      const eventHour = event.hour ? Number(event.hour.slice(-2)) : Number.NaN;
      if (!Number.isFinite(hourOfDay) || !Number.isFinite(eventHour) || eventHour !== hourOfDay) return false;
    }
    if (logType && event.logType !== logType) return false;
    if (sourceFile && event.sourceFile !== sourceFile && event.sourceName !== sourceFile) return false;
    if (method && event.method !== method) return false;
    if (status !== null && Number(event.status) !== status) return false;
    /* filterOptions publishes pods from tracker.pods, keyed on
       entry.pod/instanceId, but normalizeCorrelationEvent stores the value as
       `pod` and never sets instanceId — comparing the latter emptied the batch
       table and the export for every pod chip the summary advertised. */
    if (pod && event.pod !== pod && event.thread !== pod && event.instanceId !== pod) return false;
    // The registry publishes these as chips; without a matcher branch selecting
    // one changed nothing.
    if (clientIp && event.clientIp !== clientIp) return false;
    if (farm && event.farm !== farm) return false;
    if (renderer && String(event.renderer || '') !== renderer) return false;
    if (filterAction && String(event.filterAction || event.action || '').toUpperCase() !== filterAction.toUpperCase()) return false;
    if (module && module.toUpperCase() !== 'ALL' && String(event.module || '').toLowerCase() !== module.toLowerCase()) return false;
    if (errorCode && errorCode.toUpperCase() !== 'ALL' && String(event.errorCode || '').toUpperCase() !== errorCode.toUpperCase()) return false;
    if (cache && event.cache !== cache) return false;
    if (country && event.clientCountry !== country) return false;
    if (pop && event.pop !== pop) return false;
    if (host && event.host !== host) return false;
    if (minResponseTime !== null && Number(event.responseTime || 0) < minResponseTime) return false;
    if (maxResponseTime !== null && Number(event.responseTime || 0) > maxResponseTime) return false;
    if (minTtfb !== null && Number(event.ttfb || 0) < minTtfb) return false;
    if (maxTtfb !== null && Number(event.ttfb || 0) > maxTtfb) return false;
    if (minTtlb !== null && Number(event.ttlb || 0) < minTtlb) return false;
    if (maxTtlb !== null && Number(event.ttlb || 0) > maxTtlb) return false;
    if (search && !buildSearchText(event).includes(search)) return false;
    return true;
  };
}

function stripHeavyFields(event) {
  if (!event.stackTrace) return event;
  return {
    ...event,
    stackTrace: ''
  };
}

async function* createNormalizedEventIterator(filePath, logType, options = {}) {
  const matcher = options.matcher || (() => true);
  const tracker = options.tracker || null;
  const compact = options.compact !== false;

  for await (const entry of createEntryStream(filePath, logType)) {
    /* The request stream also emits access records (both are "HTTP" lines), so a
       shared access line would be counted twice when both formats run over the
       same file — once here and once by the access tracker. Accept only the
       records the stream is running for, the same guard analyzeMixedFile() uses. */
    if (logType === 'request' && entry.type === 'access') continue;
    if (logType === 'access' && entry.type && entry.type !== 'access') continue;
    const normalized = normalizeCorrelationEvent(entry, { filePath, logType });

    /* Match before stripping: the exception and free-text filters read
       stackTrace, and compact mode blanked it first, so an error-only batch
       reported 0 events for an exception search while the table and the export
       returned the matching row. */
    if (!matcher(normalized)) continue;

    const event = compact ? stripHeavyFields(normalized) : normalized;

    if (tracker) {
      trackSourceEntry(tracker, entry);
      tracker.matchedEvents++;
    }
    yield event;
  }
}

/* Why a batch member could not be analysed. resolveBatchSources() already ran
   the detector and passes `supported`/`warning`; a direct analyzeBatch() call
   does not, so detect the signature once here. */
async function unsupportedSourceReason(target, filePath) {
  if (target.warning) return target.warning;
  const signature = await detectLogSignature(filePath);
  return signature.unsupportedReason
    || 'Unknown log format: no supported parser matched this file.';
}

async function createMergedContexts(filePaths, options = {}) {
  const contexts = [];
  const targets = normalizeBatchTargets(filePaths);

  for (const target of targets) {
    const filePath = target.filePath;
    let detectedType = target.logType;
    let signature = null;
    if (!detectedType) {
      signature = await detectLogSignature(filePath);
      detectedType = signature.logType;
    }
    /* LOG-TYPES.md §4/5: a file whose content does not match a parser, or
       matches one below DETECTION_MIN_MATCH_RATIO without the file name
       agreeing, is *unsupported* — /api/analyze refuses it and reports why.
       The batch had no such branch: it handed the file to the AEM error stream
       (the fallback in createEntryStream), so a notes.log with 1 error record
       and 5 prose lines contributed a fabricated event that /api/analyze
       refuses to report, and the payload answered success:true with no reason
       at all. Keep the source in the payload (byType/sources, so
       sum(byType.*.files) still equals totalFiles) but give it no stream; its
       reason is reported by finalizeBatchPayload(). */
    const unsupportedReason = detectedType === 'unknown'
      ? await unsupportedSourceReason(target, filePath)
      : null;
    if (unsupportedReason) {
      const tracker = options.includeTrackers ? createSourceTracker(filePath, 'unknown') : null;
      contexts.push({
        filePath,
        logType: 'unknown',
        tracker,
        iterator: null,
        current: { done: true, value: undefined },
        supported: false,
        unsupportedReason
      });
      continue;
    }
    /* A file detected as `mixed` holds several formats, and createEntryStream()
       has no mixed branch — it fell through to the AEM error parser, so a batch
       of mixed_formats.log reported 1 of its 6 records while /api/analyze
       reported all six. Expand it into one context per format, exactly the
       contexts analyzeMixedFile() builds, so the two payloads agree. */
    let logTypes = [detectedType];
    if (detectedType === 'mixed') {
      signature = signature || await detectLogSignature(filePath);
      const presentTypes = [...new Set(signature.mixedTypes || [])]
        .filter(type => type === 'error' || ENTRY_STREAM_FACTORIES[type]);
      if (presentTypes.length) logTypes = presentTypes;
    }

    for (const logType of logTypes) {
      const tracker = options.includeTrackers ? createSourceTracker(filePath, logType) : null;
      const iterator = createNormalizedEventIterator(filePath, logType, {
        matcher: options.matcher,
        tracker,
        compact: options.compact
      });
      const current = await iterator.next();

      contexts.push({
        filePath,
        logType,
        tracker,
        iterator,
        current
      });
    }
  }

  return contexts;
}

async function* mergeNormalizedEvents(filePaths, options = {}) {
  const contexts = await createMergedContexts(filePaths, options);

  // No try/finally: a `return` inside `finally` replaces whatever the block
  // was doing, including an exception thrown by a parser, which turned a
  // failing merge into a silent success (Sonar S1143).
  while (true) {
    const active = contexts.filter(context => !context.current.done);
    if (!active.length) break;

    let selected = active[0];
    for (let i = 1; i < active.length; i++) {
      const candidate = active[i];
      if (candidate.current.value && selected.current.value &&
          getTimestampValue(candidate.current.value.timestamp) < getTimestampValue(selected.current.value.timestamp)) {
        selected = candidate;
      }
    }

    yield selected.current.value;
    selected.current = await selected.iterator.next();
  }
  return contexts;
}

async function collectBatchEvents(input, filters = {}, options = {}) {
  const filePaths = normalizeBatchTargets(input);
  const matcher = buildBatchEventMatcher(filters);
  const events = [];

  for await (const event of mergeNormalizedEvents(filePaths, {
    matcher,
    compact: options.includeStackTrace === true ? false : true,
    includeTrackers: false
  })) {
    events.push(event);
  }

  return events;
}

async function countAndExtractBatchEntries(input, filters = {}, page = 1, pageSize = 50, options = {}) {
  const filePaths = normalizeBatchTargets(input);
  const matcher = buildBatchEventMatcher(filters);
  /* The level tabs are a partition of the level-agnostic result: the single-file
     page (extractPageWithBaseCounts) and /api/raw-events/multi-error both report
     the distribution for every level while paging only the selected one. This
     page reported the filtered distribution instead, so selecting WARN zeroed
     the ERROR tab. Re-stream with the level dropped when the caller asks for the
     base counts, and apply the full matcher per event instead. */
  const levelFilterActive = Boolean(
    String(filters.level || filters.severity || '').trim() &&
    String(filters.level || filters.severity || '').trim().toUpperCase() !== 'ALL'
  );
  const wantBaseLevelCounts = options.baseLevelCounts === true && levelFilterActive;
  const levelAgnosticFilters = { ...filters };
  delete levelAgnosticFilters.level;
  delete levelAgnosticFilters.severity;
  const iteratorMatcher = wantBaseLevelCounts ? buildBatchEventMatcher(levelAgnosticFilters) : matcher;
  const baseLevelCounts = { ALL: 0, ERROR: 0, WARN: 0, INFO: 0, DEBUG: 0 };
  const entries = [];
  const stats = createEmptyMergedErrorStats();
  let total = 0;
  let skipped = (page - 1) * pageSize;

  for await (const event of mergeNormalizedEvents(filePaths, {
    matcher: iteratorMatcher,
    compact: false,
    includeTrackers: false
  })) {
    if (wantBaseLevelCounts) {
      const level = String(event.level || event.severity || '').toUpperCase();
      baseLevelCounts.ALL++;
      if (baseLevelCounts[level] !== undefined) baseLevelCounts[level]++;
      if (!matcher(event)) continue;
    }
    collectMergedErrorStats(stats, event);
    total++;
    if (skipped > 0) {
      skipped--;
      continue;
    }
    if (entries.length < pageSize) {
      entries.push(event);
    }
  }

  return {
    entries,
    total,
    ...finalizeMergedErrorStats(stats),
    ...(wantBaseLevelCounts ? { levelCounts: baseLevelCounts } : {})
  };
}

async function analyzeMergedErrorFilters(input, filters = {}) {
  const filePaths = normalizeBatchTargets(input);
  const matcher = buildBatchEventMatcher(filters);
  const stats = createEmptyMergedErrorStats();
  const grouped = {};

  for await (const event of mergeNormalizedEvents(filePaths, {
    matcher,
    compact: true,
    includeTrackers: false
  })) {
    collectMergedErrorStats(stats, event);

    const level = String(event.level || event.severity || '').toUpperCase();
    const message = event.message || event.title || '';
    const normalized = normalizeMessage(message);
    const key = `${level}:${normalized}`;

    if (!grouped[key]) {
      grouped[key] = {
        level,
        message: normalized,
        count: 0,
        firstOccurrence: event.timestamp,
        examples: [],
        category: categorizeError(message, event.logger || '')
      };
    }

    grouped[key].count++;
    if (grouped[key].examples.length < 3) {
      grouped[key].examples.push({
        timestamp: event.timestamp,
        logger: event.logger || '',
        thread: event.thread || '',
        sourceFile: event.sourceFile || '',
        stackTrace: event.stackTrace || ''
      });
    }
  }

  const levelCounts = { ...stats.levelCounts };
  const summary = finalizeMergedErrorStats(stats).summary;
  const results = Object.values(grouped).sort((a, b) => b.count - a.count);

  return {
    summary,
    results,
    levelCounts,
    ...finalizeMergedErrorStats(stats)
  };
}

async function analyzeBatch(input, filters = {}, onProgress) {
  /* Library callers get the route's validation: an unreadable numeric bound is
     reported, not silently read as "no bound" (IMP-44). */
  assertParsableNumericFilters(filters);
  const filePaths = normalizeBatchTargets(input);
  const totalFiles = filePaths.length;
  /* Every filter the caller supplied, not only advancedRules: this route
     accepted the documented vocabulary and analysed every row (D1/IMP-21). */
  const matcher = buildBatchEventMatcher(filters);
  const contexts = await createMergedContexts(filePaths, {
    matcher,
    compact: true,
    includeTrackers: true
  });
  const matchedEvents = [];

  while (true) {
    const active = contexts.filter(context => !context.current.done);
    if (!active.length) break;

    let selected = active[0];
    for (let i = 1; i < active.length; i++) {
      const candidate = active[i];
      if (candidate.current.value && selected.current.value &&
          getTimestampValue(candidate.current.value.timestamp) < getTimestampValue(selected.current.value.timestamp)) {
        selected = candidate;
      }
    }

    matchedEvents.push(selected.current.value);
    selected.current = await selected.iterator.next();

    if (onProgress) {
      const completed = contexts.filter(context => context.current.done).length;
      onProgress({ totalFiles, completedFiles: completed });
    }
  }

  return finalizeBatchPayload(contexts, matchedEvents, totalFiles);
}

/**
 * Analyses one file that holds several formats (a concatenated log). Every
 * parser's stream already skips lines it does not own, so running each of them
 * over the same file collects every record exactly once — no line is dropped and
 * each type keeps its own aggregates. The payload is the batch shape, because
 * that is what the dashboard, the CLI and the export already render for
 * "several sources".
 * @param {string} filePath
 * @param {string[]} types - formats detected in the file, most common first
 * @param {function} [onProgress]
 */
async function analyzeMixedFile(filePath, types = [], onProgress) {
  const ordered = [...new Set(types)].filter(type => type === 'error' || ENTRY_STREAM_FACTORIES[type]);
  const contexts = [];
  const matchedEvents = [];

  for (let index = 0; index < ordered.length; index++) {
    const logType = ordered[index];
    const tracker = createSourceTracker(filePath, logType);
    for await (const entry of createEntryStream(filePath, logType)) {
      /* The request stream also emits access records (both are "HTTP" lines), so
         a shared access line would be counted twice — once here and once by the
         access tracker. Accept only the records the stream is running for. */
      if (logType === 'request' && entry.type === 'access') continue;
      if (logType === 'access' && entry.type && entry.type !== 'access') continue;
      trackSourceEntry(tracker, entry);
      tracker.matchedEvents++;
      matchedEvents.push(normalizeCorrelationEvent(entry, { filePath, logType }));
    }
    contexts.push({ filePath, logType, tracker });
    if (onProgress) onProgress({ completedFiles: index + 1, totalFiles: ordered.length });
  }

  matchedEvents.sort((a, b) => getTimestampValue(a.timestamp) - getTimestampValue(b.timestamp));

  return {
    ...finalizeBatchPayload(contexts, matchedEvents, 1),
    mixedFile: true,
    mixedTypes: ordered
  };
}

function finalizeBatchPayload(contexts, matchedEvents, totalFiles) {
  const sources = contexts.map(context => {
    const source = createSourceSummary(context.tracker);
    /* An unsupported member contributes no rows; say why on its source row
       instead of leaving a silent `eventCount: 0` next to a supported file. */
    if (context.supported === false) {
      source.supported = false;
      source.warning = context.unsupportedReason || '';
    }
    return source;
  });
  const byType = listLogTypes().reduce((acc, logType) => {
    acc[logType] = { files: 0, events: 0 };
    return acc;
  }, {});
  const uniqueErrors = new Set();
  const uniqueWarnings = new Set();
  const accessSamples = [];

  let summary = {
    totalFiles,
    totalEvents: matchedEvents.length,
    totalErrors: 0,
    totalWarnings: 0,
    totalRequests: 0,
    uniqueErrors: 0,
    uniqueWarnings: 0
  };

  /* Members detection could not type. LOG-TYPES §4/5 makes such a file
     unsupported, and /api/analyze refuses it with the reason; the batch used to
     parse it with the AEM error stream and answer success with no reason at
     all. Report them the way a bundle reports members it could not analyse
     (summary.failedFiles + warnings), so a partially-bad batch is not a silent
     one. */
  const unsupportedSources = contexts
    .filter(context => context.supported === false)
    .map(context => ({
      fileName: path.basename(context.filePath),
      filePath: context.filePath,
      reason: context.unsupportedReason || ''
    }));
  summary.failedFiles = unsupportedSources.length;

  contexts.forEach((context) => {
    const tracker = context.tracker;
    // A file detection reports as "unknown" has no registry bucket; keeping the
    // pre-seeded map meant sum(byType.files) silently missed it while totalFiles
    // counted it.
    const typeBucket = byType[tracker.logType] || (byType[tracker.logType] = { files: 0, events: 0 });
    typeBucket.files++;
    typeBucket.events += tracker.matchedEvents;

    summary.totalErrors += tracker.totalErrors;
    summary.totalWarnings += tracker.totalWarnings;
    summary.totalRequests += tracker.totalRequests;

    // Request and access records are both timed HTTP records; the batch summary
    // must aggregate the same samples the single-file summaries counted.
    if (tracker.logType === 'access' || tracker.logType === 'request') {
      accessSamples.push(...tracker.responseTimes);
      summary.totalBytes = (summary.totalBytes || 0) + tracker.totalBytes;
      summary.slowRequests = (summary.slowRequests || 0) + tracker.slowRequests;
    }

    tracker.uniqueErrorMessages.forEach(message => uniqueErrors.add(message));
    tracker.uniqueWarningMessages.forEach(message => uniqueWarnings.add(message));
  });

  // Merged latency across every timed HTTP source (request and access), same
  // fields and same percentile definition as the single-file view.
  if (contexts.some(context => context.tracker.logType === 'access' || context.tracker.logType === 'request')) {
    const sorted = [...accessSamples].sort((a, b) => a - b);
    const totalTime = sorted.reduce((sum, value) => sum + value, 0);
    summary.avgResponseTime = sorted.length ? Math.round(totalTime / sorted.length) : null;
    summary.p50ResponseTime = nearestRank(sorted, 0.5);
    summary.p95ResponseTime = nearestRank(sorted, 0.95);
    summary.p99ResponseTime = nearestRank(sorted, 0.99);
  }

  summary.uniqueErrors = uniqueErrors.size;
  summary.uniqueWarnings = uniqueWarnings.size;

  const correlationData = buildCorrelationData(matchedEvents);
  const mergedErrorStats = finalizeMergedErrorStats(
    matchedEvents.reduce((stats, event) => {
      collectMergedErrorStats(stats, event);
      return stats;
    }, createEmptyMergedErrorStats())
  );
  const { summary: mergedSummary, ...mergedFields } = mergedErrorStats;

  const batchLogType = contexts.length === 1
    ? contexts[0].tracker.logType
    : [...new Set(contexts.map(c => c.tracker.logType).filter(Boolean))].length === 1
      ? contexts[0].tracker.logType
      : 'mixed';

  const aggregatedStats = contexts.reduce((acc, context) => {
    const tracker = context.tracker;
    if (tracker.logType === 'request' || tracker.logType === 'access' || tracker.logType === 'cdn') {
      Object.keys(tracker.methods || {}).forEach(m => acc.methods[m] = (acc.methods[m] || 0) + tracker.methods[m]);
      Object.keys(tracker.statuses || {}).forEach(s => acc.statuses[s] = (acc.statuses[s] || 0) + tracker.statuses[s]);
    }
    if (tracker.logType === 'request' || tracker.logType === 'access') {
      Object.keys(tracker.pods || {}).forEach(p => acc.pods[p] = (acc.pods[p] || 0) + tracker.pods[p]);
      Object.keys(tracker.clientIps || {}).forEach(ip => acc.clientIps[ip] = (acc.clientIps[ip] || 0) + tracker.clientIps[ip]);
    }
    if (tracker.logType === 'cdn') {
      Object.keys(tracker.cacheStatuses || {}).forEach(c => acc.cacheStatuses[c] = (acc.cacheStatuses[c] || 0) + tracker.cacheStatuses[c]);
      Object.keys(tracker.countries || {}).forEach(c => acc.countries[c] = (acc.countries[c] || 0) + tracker.countries[c]);
      Object.keys(tracker.pops || {}).forEach(p => acc.pops[p] = (acc.pops[p] || 0) + tracker.pops[p]);
      Object.keys(tracker.hosts || {}).forEach(h => acc.hosts[h] = (acc.hosts[h] || 0) + tracker.hosts[h]);
    }
    if (tracker.logType === 'dispatcher') {
      Object.keys(tracker.levels || {}).forEach(l => acc.levels[l] = (acc.levels[l] || 0) + tracker.levels[l]);
      Object.keys(tracker.farms || {}).forEach(f => acc.farms[f] = (acc.farms[f] || 0) + tracker.farms[f]);
      Object.keys(tracker.renderers || {}).forEach(r => acc.renderers[r] = (acc.renderers[r] || 0) + tracker.renderers[r]);
      Object.keys(tracker.filterActions || {}).forEach(a => acc.filterActions[a] = (acc.filterActions[a] || 0) + tracker.filterActions[a]);
      Object.keys(tracker.cacheStatuses || {}).forEach(c => acc.cacheStatuses[c] = (acc.cacheStatuses[c] || 0) + tracker.cacheStatuses[c]);
    }
    if (tracker.logType === 'httpderror') {
      Object.keys(tracker.levels || {}).forEach(l => acc.levels[l] = (acc.levels[l] || 0) + tracker.levels[l]);
      Object.keys(tracker.modules || {}).forEach(m => acc.modules[m] = (acc.modules[m] || 0) + tracker.modules[m]);
      Object.keys(tracker.errorCodes || {}).forEach(c => acc.errorCodes[c] = (acc.errorCodes[c] || 0) + tracker.errorCodes[c]);
      Object.keys(tracker.clientIps || {}).forEach(ip => acc.clientIps[ip] = (acc.clientIps[ip] || 0) + tracker.clientIps[ip]);
    }
    if (tracker.logType === 'error') {
      Object.keys(tracker.loggers || {}).forEach(l => acc.loggers[l] = (acc.loggers[l] || 0) + tracker.loggers[l]);
      Object.keys(tracker.threads || {}).forEach(t => acc.threads[t] = (acc.threads[t] || 0) + tracker.threads[t]);
      Object.keys(tracker.pods || {}).forEach(p => acc.pods[p] = (acc.pods[p] || 0) + tracker.pods[p]);
      Object.keys(tracker.packages || {}).forEach(p => acc.packages[p] = (acc.packages[p] || 0) + tracker.packages[p]);
      Object.keys(tracker.exceptions || {}).forEach(e => acc.exceptions[e] = (acc.exceptions[e] || 0) + tracker.exceptions[e]);
    }
    return acc;
  }, {
    methods: {}, statuses: {}, pods: {}, cacheStatuses: {}, countries: {}, pops: {}, hosts: {},
    loggers: {}, threads: {}, packages: {}, exceptions: {},
    farms: {}, renderers: {}, filterActions: {}, modules: {}, errorCodes: {}, clientIps: {}, levels: {}
  });

  const filterOptions = buildFilterOptionsFromStats(aggregatedStats, batchLogType);

  return {
    logType: 'batch',
    summary: {
      ...summary,
      byType
    },
    sources,
    filterOptions,
    loggers: aggregatedStats.loggers,
    threads: aggregatedStats.threads,
    packages: aggregatedStats.packages,
    exceptions: aggregatedStats.exceptions,
    correlation: {
      summary: correlationData.summary,
      hourOfDaySeverity: correlationData.hourOfDaySeverity,
      incidents: correlationData.incidents
    },
    mergedSummary,
    ...mergedFields,
    unsupportedSources,
    warnings: unsupportedSources.map(source => `${source.fileName}: ${source.reason}`)
  };
}

module.exports = {
  analyzeBatch,
  analyzeMixedFile,
  analyzeMergedErrorFilters,
  buildBatchEventMatcher,
  collectBatchEvents,
  countAndExtractBatchEntries
};

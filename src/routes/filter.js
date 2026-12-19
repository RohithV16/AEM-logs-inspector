/* === Imports === */
const express = require('express');
const {
  detectLogTypeAndCreateStream,
  parseLogFile,
  createLogStream,
  createRequestLogStream,
  createCDNLogStream,
  createDispatcherLogStream,
  createHttpdErrorLogStream
} = require('../parser');
const { buildEntryFilter, buildRequestFilter, buildCDNFilter } = require('../services/errorLogService');
const { buildRequestFilter: buildRequestFilterSvc } = require('../services/requestLogService');
const { buildCDNFilter: buildCDNFilterSvc } = require('../services/cdnLogService');
const { buildDispatcherFilter, analyzeDispatcherLogFromStream } = require('../services/dispatcherLogService');
const { buildHttpdErrorFilter, analyzeHttpdErrorLogFromStream } = require('../services/httpdErrorLogService');
const { analyzeEntries, getSummaryFromEntries, getTimelineData, filterAndAnalyzeStream, buildErrorFilterStats, getTrendComparison } = require('../analyzer');
const { getHourBucket } = require('../services/correlationService');
const { validateFilePath, sanitizeErrorMessage, shouldUseStream } = require('../utils/files');
const { MAX_FILE_SIZE } = require('../utils/constants');
const { isSafeRegex } = require('../utils/regex');
const { assertParsableNumericFilters } = require('../utils/filters');
const { parseTimestampAsUtc } = require('../utils/dates');

/* A bound that is present but unparseable must fail loudly: silently dropping
   it returned the whole file while reporting success. Only startDate/endDate
   were checked before, and only in the in-memory error branch, so `from`/`to`
   — the names the other log types use — were ignored on every path. */
function assertParsableDateBound(value, label) {
  if (value === undefined || value === null) return;
  if (String(value).trim() === '') return;
  if (!parseTimestampAsUtc(value)) {
    throw new Error(`Invalid ${label}`);
  }
}

/* LOG-TYPES.md §6 publishes one filter vocabulary: `status`/`httpStatus`,
   `minTime`/`minResponseTime`, `maxTime`/`maxResponseTime`, `cache`/
   `cacheStatus` and `country`/`clientCountry` are aliases, and /api/raw-events
   plus the batch endpoints honour both spellings. This route used to hand the
   body straight to the services, which read only the canonical name, so
   `minResponseTime=999999` or `clientCountry=GB` returned the whole file with
   success:true while the sibling endpoints returned the filtered set. Normalise
   once here, before any branch runs, so an absent canonical key is filled from
   its alias; an explicitly supplied canonical value (even an empty one) wins. */
function normalizeFilterAliases(filters) {
  if (!filters || typeof filters !== 'object') return filters;
  const isBlank = (value) => value === undefined || value === null || String(value).trim() === '';
  const normalized = { ...filters };
  const aliasPairs = [
    ['status', 'httpStatus'],
    ['minTime', 'minResponseTime'],
    ['maxTime', 'maxResponseTime'],
    ['cache', 'cacheStatus'],
    ['country', 'clientCountry']
  ];
  for (const [canonical, alias] of aliasPairs) {
    if (isBlank(normalized[canonical]) && !isBlank(normalized[alias])) {
      normalized[canonical] = normalized[alias];
    }
  }
  return normalized;
}

async function* applyFilterToStream(inputStream, filterFn) {
  for await (const entry of inputStream) {
    if (filterFn(entry)) {
      yield entry;
    }
  }
}

/**
 * Creates the filter router with endpoints for filtered log analysis
 * @returns {express.Router} Express router with filter endpoints
 */
function createFilterRouter() {
  const router = express.Router();

  function validateRegexFilters(filters = {}) {
    const regexFields = ['search', 'logger', 'thread'];

    for (const field of regexFields) {
      const rawValue = filters[field];
      const candidates = Array.isArray(rawValue) ? rawValue : [rawValue];

      for (const candidate of candidates) {
        if (!candidate) continue;
        const regexValidation = isSafeRegex(String(candidate));
        if (regexValidation && regexValidation.error) {
          throw new Error(regexValidation.error);
        }
      }
    }
  }

  /* === POST /api/filter === */
  /* Apply filters to log entries and return aggregated statistics */
  router.post('/filter', async (req, res) => {
    const { filePath } = req.body;
    /* Alias spellings of the canonical filters (see normalizeFilterAliases). */
    let filters = normalizeFilterAliases(req.body.filters);

    // startDate/endDate are the dashboard/documentation names for the error-log
    // date bounds; buildEntryFilter speaks from/to. Normalise once, before either
    // branch runs, so the bound is actually applied instead of silently dropped
    // (issue #24). The values are still validated by the error branch below.
    if (filters) {
      if (!filters.from && filters.startDate) filters.from = filters.startDate;
      if (!filters.to && filters.endDate) filters.to = filters.endDate;
    }
    
    try {
      let targetPath;

      if (filters) {
        assertParsableDateBound(filters.startDate, 'start date');
        assertParsableDateBound(filters.endDate, 'end date');
        assertParsableDateBound(filters.from, 'from date');
        assertParsableDateBound(filters.to, 'to date');
        /* Numeric predicates are validated the same way: an unreadable
           `status`/`minTime` was dropped, so the whole file came back with
           success:true while the batch routes answered zero rows. */
        assertParsableNumericFilters(filters);
      }
      
      if (filePath) {
        targetPath = validateFilePath(filePath);
      } else {
        throw new Error('No file path provided');
      }

      validateRegexFilters(filters || {});
      
      /* Detect log type to apply appropriate filtering logic */
      const { logType, stream } = await detectLogTypeAndCreateStream(targetPath);
      
      /* Request / Access log filtering - aggregates by method, status, pod, and time */
      if (logType === 'request' || logType === 'access') {
        const requestFilters = filters || {};
        const filter = buildRequestFilterSvc(requestFilters);
        const requestStream = stream || createRequestLogStream(targetPath);
        
        const methods = {};
        const statuses = {};
        const pods = {};
        const clientIps = {};
        let totalRequests = 0;
        let totalResponseTime = 0;
        let totalBytes = 0;
        let slowRequests = 0;
        const responseTimes = [];
        const timeline = {};
        
        for await (const entry of requestStream) {
          if (!filter(entry)) continue;
          
          totalRequests++;
          if (entry.method) methods[entry.method] = (methods[entry.method] || 0) + 1;
          if (entry.status) {
            statuses[entry.status] = (statuses[entry.status] || 0) + 1;
          }
          /* Latency belongs to the record, not to its HTTP status: an access log
             line can carry a duration while the status field is "-". Gating this
             on the status both dropped those durations and divided by a zero
             length, so the filtered summary reported null while /api/analyze
             reported the real average for the same file. */
          if (Number.isFinite(entry.responseTime)) {
            responseTimes.push(entry.responseTime);
            totalResponseTime += entry.responseTime;
            if (entry.responseTime > 1000) slowRequests++;
          }
          if (Number.isFinite(Number(entry.bytes)) && Number(entry.bytes) > 0) {
            totalBytes += Number(entry.bytes);
          }
          if (entry.clientIp) clientIps[entry.clientIp] = (clientIps[entry.clientIp] || 0) + 1;
          if (entry.pod) pods[entry.pod] = (pods[entry.pod] || 0) + 1;
          if (entry.timestamp || entry.rawTimestamp) {
            /* Canonical hourly axis. Slicing the raw string to 13 characters
               collapsed hours 00-09 of a CLF stamp into "29/Mar/2026:0", so a
               two-hour file came back as one merged bucket. */
            const hour = getHourBucket(entry.rawTimestamp || entry.timestamp);
            if (hour) {
              if (!timeline[hour]) timeline[hour] = { requests: 0, errors: 0, slow: 0 };
              timeline[hour].requests++;
              if (entry.status >= 400) timeline[hour].errors++;
              if (Number(entry.responseTime || 0) > 1000) timeline[hour].slow++;
            }
          }
        }
        
        responseTimes.sort((a, b) => a - b);
        // Same definition as requestLogService so the filtered view and the full
        // analysis of one file agree; no samples means "not measured" (null),
        // not a measured 0 ms.
        const nearestRank = (sorted, p) => {
          if (!sorted.length) return null;
          const rank = Math.ceil(p * sorted.length) - 1;
          return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
        };
        const avgResponseTime = responseTimes.length > 0
          ? Math.round(totalResponseTime / responseTimes.length)
          : null;
        
        return res.json({
          success: true,
          logType,
          summary: {
            totalRequests,
            avgResponseTime,
            slowRequests,
            totalBytes,
            p50ResponseTime: nearestRank(responseTimes, 0.5),
            p95ResponseTime: nearestRank(responseTimes, 0.95),
            p99ResponseTime: nearestRank(responseTimes, 0.99)
          },
          timeline,
          methods,
          statuses,
          pods,
          clientIps
        });
      }
      
      /* CDN log filtering - aggregates by cache status, country, PoP, and host */
      if (logType === 'cdn') {
        const cdnFilters = filters || {};
        const filter = buildCDNFilterSvc(cdnFilters);
        const cdnStream = stream || createCDNLogStream(targetPath);
        
        const methods = {};
        const statuses = {};
        const cacheStatuses = {};
        const countries = {};
        const pops = {};
        const hosts = {};
        let totalRequests = 0;
        const timeline = {};
        
        for await (const entry of cdnStream) {
          if (!filter(entry)) continue;
          
          totalRequests++;
          if (entry.method) methods[entry.method] = (methods[entry.method] || 0) + 1;
          if (entry.status) statuses[entry.status] = (statuses[entry.status] || 0) + 1;
          if (entry.cache) cacheStatuses[entry.cache] = (cacheStatuses[entry.cache] || 0) + 1;
          if (entry.clientCountry) countries[entry.clientCountry] = (countries[entry.clientCountry] || 0) + 1;
          if (entry.pop) pops[entry.pop] = (pops[entry.pop] || 0) + 1;
          if (entry.host) hosts[entry.host] = (hosts[entry.host] || 0) + 1;
          if (entry.timestamp) {
            const hour = getHourBucket(entry.timestamp);
            if (hour) {
              if (!timeline[hour]) timeline[hour] = { requests: 0, errors: 0, cacheHits: 0 };
              timeline[hour].requests++;
              if (entry.status >= 400) timeline[hour].errors++;
              if (entry.cache === 'HIT') timeline[hour].cacheHits++;
            }
          }
        }
        
        return res.json({
          success: true,
          logType: 'cdn',
          summary: { totalRequests },
          timeline,
          methods,
          statuses,
          cacheStatuses,
          countries,
          pops,
          hosts
        });
      }

      /* Dispatcher log filtering */
      if (logType === 'dispatcher') {
        const dispatcherFilters = filters || {};
        const filter = buildDispatcherFilter(dispatcherFilters);
        const dispatcherStream = stream || createDispatcherLogStream(targetPath);
        const filteredStream = applyFilterToStream(dispatcherStream, filter);
        const analysis = await analyzeDispatcherLogFromStream(filteredStream);

        return res.json({
          success: true,
          logType: 'dispatcher',
          summary: analysis.summary,
          filterRules: analysis.filterRules,
          farms: analysis.farms,
          renderers: analysis.renderers,
          cacheStatuses: analysis.cacheStatuses,
          topUrls: analysis.topUrls,
          slowestRequests: analysis.slowestRequests,
          timeline: analysis.timeline
        });
      }

      /* HTTPD Error log filtering */
      if (logType === 'httpderror') {
        const httpdFilters = filters || {};
        const filter = buildHttpdErrorFilter(httpdFilters);
        const httpdStream = stream || createHttpdErrorLogStream(targetPath);
        const filteredStream = applyFilterToStream(httpdStream, filter);
        const analysis = await analyzeHttpdErrorLogFromStream(filteredStream);

        return res.json({
          success: true,
          logType: 'httpderror',
          summary: analysis.summary,
          levels: analysis.levels,
          modules: analysis.modules,
          errorCodes: analysis.errorCodes,
          clientIps: analysis.clientIps,
          groupedMessages: analysis.groupedMessages,
          timeline: analysis.timeline
        });
      }
      
      /* AEM Error Log Filtering */
      /* Complex filtering with date range, logger, thread, package, and regex support */
      
      /* Choose streaming or in-memory approach based on file size */
      /* Streaming required for files > 50MB to avoid memory issues */
      const useStream = shouldUseStream(targetPath);
      
      if (useStream) {
        /* For large files: stream through data and apply filters incrementally */
        const filtered = await filterAndAnalyzeStream(stream || createLogStream(targetPath), filters);
        const httpMethods = filtered.httpMethods || {};
        return res.json({
          success: true,
          summary: filtered.summary,
          results: filtered.results,
          timeline: filtered.timeline,
          loggerDist: filtered.loggers,
          filterError: filtered.filterError,
          hourlyHeatmap: filtered.hourlyHeatmap || {},
          threadDist: filtered.threads,
          logType: 'error',
          loggers: filtered.loggers,
          threads: filtered.threads,
          packages: filtered.packages,
          exceptions: filtered.exceptions,
          httpMethods,
          packageThreads: filtered.packageThreads,
          packageExceptions: filtered.packageExceptions,
          categories: Object.keys(filtered.categories || {}).sort()
        });
      } else {
        /* For smaller files: load all entries into memory for faster filtering */
        let entries;

        if (stream) {
          entries = [];
          for await (const entry of stream) {
            entries.push(entry);
          }
        } else {
          entries = parseLogFile(targetPath);
        }

        if (filters) {
          /* Bounds were validated once at the route entry, before the log type
             or file size chose a branch. */
          const filter = buildEntryFilter(filters);
          entries = entries.filter(filter);
        }

        const stats = buildErrorFilterStats(entries);
        /* Aggregate filtered entries into grouped results */
        const results = analyzeEntries(entries);
        const summary = getSummaryFromEntries(entries);
        const timeline = getTimelineData(entries);
        const loggerDist = stats.loggers;
        const threadDist = stats.threads;
        const packageDist = stats.packages;
        const exceptionDist = stats.exceptions;
        const httpMethods = stats.httpMethods || {};
        const packageThreads = stats.packageThreads;
        const packageExceptions = stats.packageExceptions;
        const categories = Object.keys(stats.categories).sort();
        const hourlyHeatmap = stats.hourlyHeatmap;
        return res.json({
          success: true,
          summary,
          results,
          timeline,
          loggerDist,
          filterError: null,
          hourlyHeatmap,
          threadDist,
          logType: 'error',
          loggers: loggerDist,
          threads: threadDist,
          packages: packageDist,
          exceptions: exceptionDist,
          httpMethods,
          packageThreads,
          packageExceptions,
          categories
        });
      }
    } catch (error) {
      /* Sanitize error message to prevent XSS in client response */
      res.json({ success: false, error: sanitizeErrorMessage(error.message) });
    }
  });

  /* === POST /api/trend === */
  /* Compare error patterns across multiple days to identify trends */
  router.post('/trend', async (req, res) => {
    const { filePath, days } = req.body;
    try {
      if (!filePath) throw new Error('No file path provided');
      const targetPath = validateFilePath(filePath);
      const parsedDays = Number(days);

      if (!Number.isInteger(parsedDays) || parsedDays <= 0) {
        throw new Error('Days must be a positive integer.');
      }

      /* Compare error patterns across specified number of days */
      const trend = await getTrendComparison(targetPath, parsedDays);
      res.json({ success: true, trend });
    } catch (error) {
      res.json({ success: false, error: sanitizeErrorMessage(error.message) });
    }
  });

  return router;
}

/* === Module Exports === */
module.exports = createFilterRouter;

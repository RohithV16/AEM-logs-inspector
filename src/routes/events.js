/* === Imports === */
const express = require('express');
const { detectLogTypeAndCreateStream } = require('../parser');
const { buildEntryFilter, extractPageWithBaseCounts } = require('../services/errorLogService');
const { buildRequestFilter, countAndExtractRequestEntries, countAndExtractRequestEntriesFromStream } = require('../services/requestLogService');
const { buildCDNFilter, countAndExtractCDNEntries, countAndExtractCDNEntriesFromStream } = require('../services/cdnLogService');
const {
  countAndExtractDispatcherEntries,
  countAndExtractDispatcherEntriesFromStream
} = require('../services/dispatcherLogService');
const {
  countAndExtractHttpdErrorEntries,
  countAndExtractHttpdErrorEntriesFromStream
} = require('../services/httpdErrorLogService');
const { validateFilePath, sanitizeErrorMessage } = require('../utils/files');
const { isSafeRegex } = require('../utils/regex');
const { assertParsableNumericFilters } = require('../utils/filters');
const { parseTimestampAsUtc } = require('../utils/dates');
const { normalizeFilterAliases } = require('../utils/filterAliases');

/* A bound that cannot be parsed used to be dropped, so a bad from/to returned
   every row while reporting success (LOG-TYPES.md: a bound that cannot be
   parsed is reported, not silently ignored). */
function assertParsableDateBound(value, label) {
  if (value === undefined || value === null) return;
  if (String(value).trim() === '') return;
  if (!parseTimestampAsUtc(value)) {
    throw new Error(`Invalid ${label}`);
  }
}

function withoutLevelFilter(filters = {}) {
  const normalized = { ...(filters || {}) };
  delete normalized.level;
  delete normalized.severity;
  return normalized;
}

/**
 * Creates the events router with endpoints for paginated log event retrieval
 * @returns {express.Router} Express router with events endpoints
 */
function createEventsRouter() {
  const router = express.Router();

  /* === POST /api/raw-events === */
  /* Paginated endpoint for retrieving individual log entries with optional filtering */
  router.post('/raw-events', async (req, res) => {
    /* Destructure with defaults for pagination parameters */
    /* The single-file view and the batch view read the same filter vocabulary
       (LOG-TYPES.md §6): `status`/`httpStatus`, `minTime`/`minResponseTime`,
       `country`/`clientCountry` and `cache`/`cacheStatus` are aliases. Only the
       batch endpoints honoured the first spelling of each pair, so passing
       `minTime=999999` or `status=999` here returned every row with
       success:true while /api/raw-events/batch returned none. */
    const { filePath, page = 1, perPage = 50, level, severity, search, from, to,
            startDate, endDate,
            logger, thread, package: pkg, exception, category,
            httpMethod, requestPath,
            method, status, httpStatus,
            minResponseTime, maxResponseTime, minTime, maxTime, pod,
            cache, cacheStatus, clientCountry, country, pop, host, minTtfb, maxTtfb,
            minTtlb, maxTtlb,
            filterAction, farm,
            module, errorCode, code, clientIp, ip    } = normalizeFilterAliases(req.body || {});

    try {
      let targetPath;

      /* startDate/endDate are the bound names the dashboard, README and the
         batch routes use; from/to are the ones the services read. Only the
         latter were read here, so a startDate/endDate bound was silently
         dropped and every row came back with success:true (and an unparseable
         one was not reported, unlike /api/filter and the batch pages, which
         share the documented vocabulary). Normalise once, before the log type
         picks a branch: an explicitly supplied from/to wins. */
      assertParsableDateBound(startDate, 'start date');
      assertParsableDateBound(endDate, 'end date');
      assertParsableDateBound(from, 'from date');
      assertParsableDateBound(to, 'to date');
      /* Same rule for the numeric predicates (see utils/filters): an
         unreadable status/latency bound used to be dropped here too. */
      assertParsableNumericFilters({
        status, httpStatus, minTime, minResponseTime, maxTime, maxResponseTime,
        minTtfb, maxTtfb, minTtlb, maxTtlb
      });

      const isBlank = (value) => value === undefined || value === null || String(value).trim() === '';
      const fromBound = isBlank(from) ? startDate : from;
      const toBound = isBlank(to) ? endDate : to;

      if (filePath) {
        targetPath = validateFilePath(filePath);
      } else {
        throw new Error('File path required.');
      }

      if (search) {
        const regexValidation = isSafeRegex(search);
        if (regexValidation && regexValidation.error) {
          return res.json({ success: false, error: regexValidation.error });
        }
      }

      /* Detect log type to apply appropriate filter and extraction logic */
      const { logType, stream } = await detectLogTypeAndCreateStream(targetPath, {
        logOptions: { levels: 'all' }
      });

      const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
      const safePerPage = Math.max(1, Number.parseInt(perPage, 10) || 50);

      /* Dispatcher log: filter by level, action, farm, cache, date, search */
      if (logType === 'dispatcher') {
        const dispatcherFilters = {
          level: level || severity,
          filterAction,
          farm,
          cache,
          cacheStatus: cache,
          search,
          from: fromBound,
          to: toBound
        };
        const { total, entries: events } = stream
          ? await countAndExtractDispatcherEntriesFromStream(stream, dispatcherFilters, safePage, safePerPage)
          : await countAndExtractDispatcherEntries(targetPath, dispatcherFilters, safePage, safePerPage);

        return res.json({
          success: true,
          total,
          page: safePage,
          perPage: safePerPage,
          totalPages: Math.ceil(total / safePerPage),
          events,
          logType: 'dispatcher'
        });
      }

      /* HTTPD error log: filter by level, module, errorCode, clientIp, date, search */
      if (logType === 'httpderror') {
        const httpdFilters = {
          level: level || severity,
          module,
          errorCode: errorCode || code,
          code: errorCode || code,
          clientIp: clientIp || ip,
          ip: clientIp || ip,
          search,
          from: fromBound,
          to: toBound
        };
        const { total, entries: events } = stream
          ? await countAndExtractHttpdErrorEntriesFromStream(stream, httpdFilters, safePage, safePerPage)
          : await countAndExtractHttpdErrorEntries(targetPath, httpdFilters, safePage, safePerPage);

        return res.json({
          success: true,
          total,
          page: safePage,
          perPage: safePerPage,
          totalPages: Math.ceil(total / safePerPage),
          events,
          logType: 'httpderror'
        });
      }

      /* Request / Access log: filter by method, status, response time, pod, client IP */
      if (logType === 'request' || logType === 'access') {
        const requestFilters = {
          search, from: fromBound, to: toBound, method,
          status,
          /* buildRequestFilter speaks minTime/maxTime; the dashboard and the
             batch vocabulary use minResponseTime/maxResponseTime. Accept both. */
          minTime: minResponseTime ?? minTime,
          maxTime: maxResponseTime ?? maxTime,
          pod,
          clientIp: clientIp || ip
        };
        const { total, entries: events } = stream
          ? await countAndExtractRequestEntriesFromStream(stream, requestFilters, safePage, safePerPage)
          : await countAndExtractRequestEntries(targetPath, requestFilters, safePage, safePerPage);

        return res.json({
          success: true,
          total,
          page: safePage,
          perPage: safePerPage,
          totalPages: Math.ceil(total / safePerPage),
          events,
          logType
        });
      }

      /* CDN log: filter by cache status, country, PoP, host, TTFB */
      if (logType === 'cdn') {
        const cdnFilters = {
          search, from: fromBound, to: toBound, method,
          status,
          /* Same aliases the batch matcher publishes: `country`/`clientCountry`
             and `cache`/`cacheStatus`. buildCDNFilter reads cache/country, so the
             alternate spelling was silently dropped here. */
          cache: cache || cacheStatus,
          country,
          /* buildCDNFilter now reads the client IP the batch matcher advertises
             (IMP-05); this branch did not forward it, so the route ignored it. */
          clientIp,
          pop, host, minTtfb, maxTtfb,
          /* buildCDNFilter reads both TTLB bounds and /api/filter applies
             them, but this branch copied only the two TTFB bounds, so a TTLB
             bound filtered the summary and returned every row here. */
          minTtlb, maxTtlb
        };
        const { total, entries: events } = stream
          ? await countAndExtractCDNEntriesFromStream(stream, cdnFilters, safePage, safePerPage)
          : await countAndExtractCDNEntries(targetPath, cdnFilters, safePage, safePerPage);

        return res.json({
          success: true,
          total,
          page: safePage,
          perPage: safePerPage,
          totalPages: Math.ceil(total / safePerPage),
          events,
          logType: 'cdn'
        });
      }

      /* AEM Error log: Build filter with support for level, logger, thread, pod, package, exception, category */
      const activeFilters = { level: level || severity, search, from: fromBound, to: toBound, logger, thread, pod, package: pkg, exception, category, httpMethod, requestPath };
      const { entries: events, total, levelCounts } = await extractPageWithBaseCounts(
        targetPath,
        activeFilters,
        safePage,
        safePerPage
      );

      /* Return paginated results with total count and level counts for filter chips */
      res.json({
        success: true,
        total,
        page: safePage,
        perPage: safePerPage,
        totalPages: Math.ceil(total / safePerPage),
        events,
        levelCounts,
        logType: 'error'
      });
    } catch (error) {
      /* Sanitize error to prevent XSS in client response */
      res.json({ success: false, error: sanitizeErrorMessage(error.message) });
    }
  });

  return router;
}

/* === Module Exports === */
module.exports = createEventsRouter;

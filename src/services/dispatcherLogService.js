const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { createDispatcherLogStream, parseDispatcherTimestamp } = require('../parser');
const { getCached, setCached } = require('../utils/analysisCache');
const { STREAM_THRESHOLD } = require('../utils/constants');
const { hasExplicitTimezone, parseTimestampAsUtc } = require('../utils/dates');
const { isSafeRegex } = require('../utils/regex');
const { compareStrings } = require('../utils/sort');

/* === Core Analysis === */

/**
 * Determines whether worker thread should be used for dispatcher log analysis.
 * @param {string} filePath - Path to log file
 * @param {Object} options - Options object
 * @returns {boolean} True if worker should be used
 */
function shouldUseWorkerForAnalysis(filePath, options = {}) {
  if (options.disableWorker) return false;
  if (!filePath) return false;
  try {
    // NOSONAR -- filePath is validated at the API/CLI boundary before analysis.
    return fs.statSync(filePath).size > STREAM_THRESHOLD;
  } catch {
    return false;
  }
}

/**
 * Spawns worker thread for dispatcher log analysis.
 * @param {string} filePath - Path to log file
 * @param {function} onProgress - Progress callback
 * @returns {Promise<Object>} Analysis results
 */
function runAnalysisWorker(filePath, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '../workers/analyzeWorker.js'), {
      workerData: { service: 'dispatcher', filePath }
    });

    worker.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'progress' && onProgress) {
        onProgress(message.payload || {});
        return;
      }
      if (message.type === 'result') {
        resolve(message.payload);
      }
    });

    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`Analysis worker exited with code ${code}`));
      }
    });
  });
}

const BUCKET_MONTHS = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12'
};

/**
 * Derives an hourly bucket string (YYYY-MM-DD HH) from a log entry.
 * The bucket is the wall clock written in the line (classic
 * `Sun Mar 29 00:00:00 2026`, or Cloud Manager `17/Jul/2020:23:48:06 +0000`),
 * the same way the request and CDN services bucket. Deriving it from Date
 * getters instead made a zone-carrying line land in a different hour on IST
 * than on UTC CI, which contradicts the zone promise in LOG-TYPES.md §1.1.
 * @param {Object} entry - Parsed dispatcher log entry
 * @returns {string|null} Hourly key or null if unparseable
 */
function getHourBucket(entry) {
  const text = entry && entry.timestamp ? String(entry.timestamp).trim() : '';

  const clf = text.match(/^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})/);
  if (clf) {
    const month = BUCKET_MONTHS[clf[2]];
    if (month) return `${clf[3]}-${month}-${clf[1].padStart(2, '0')} ${clf[4]}`;
  }

  const classic = text.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/);
  if (classic) {
    const month = BUCKET_MONTHS[classic[1]];
    if (month) return `${classic[6]}-${month}-${classic[2].padStart(2, '0')} ${classic[3]}`;
  }

  // Unknown timestamp shape: fall back to the parsed instant (local fields keep
  // the old behaviour for anything neither dialect covers).
  const d = entry && entry.parsedTimestamp instanceof Date && !Number.isNaN(entry.parsedTimestamp.getTime())
    ? entry.parsedTimestamp
    : (entry && entry.timestamp ? parseDispatcherTimestamp(entry.timestamp) : null);

  if (!d || Number.isNaN(d.getTime())) return null;

  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}`;
}

/**
 * Analyzes dispatcher logs from an async stream.
 * @param {AsyncIterable} stream - Stream yielding parsed dispatcher entries
 * @param {string} filePath - Path to the dispatcher log file
 * @param {function} onProgress - Optional callback for progress updates
 * @returns {Promise<Object>} Analysis results
 */
async function analyzeDispatcherLogFromStream(stream, filePath, onProgress) {
  if (!onProgress && filePath) {
    const cached = getCached(filePath);
    if (cached) return cached;
  }

  let fileSize = 0;
  if (filePath) {
    try {
      // NOSONAR -- filePath is validated at the API/CLI boundary before analysis.
      fileSize = fs.statSync(filePath).size;
    } catch {
      fileSize = 0;
    }
  }

  let totalEvents = 0;
  let totalRequests = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  let allowedRequests = 0;
  let blockedRequests = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let cacheRevalidates = 0;
  let slowRequests = 0;
  let totalResponseTime = 0;
  let responseTimeCount = 0;

  const blockedPaths = {};
  const farms = {};
  const renderers = {};
  const cacheStatuses = {};
  const urlStats = {};
  const slowestRequests = [];
  const timeline = {};
  const levels = {};
  const filterActions = {};
  const results = [];

  for await (const entry of stream) {
    totalEvents++;

    if (entry.level) {
      levels[entry.level] = (levels[entry.level] || 0) + 1;
      if (entry.level === 'ERROR') totalErrors++;
      if (entry.level === 'WARN') totalWarnings++;
    }

    const action = entry.filterAction || (entry.action === 'ALLOW' || entry.action === 'BLOCK' ? entry.action : null);
    if (action === 'ALLOW') {
      allowedRequests++;
      filterActions['ALLOW'] = (filterActions['ALLOW'] || 0) + 1;
    } else if (action === 'BLOCK') {
      blockedRequests++;
      filterActions['BLOCK'] = (filterActions['BLOCK'] || 0) + 1;
      const blockedPath = entry.filterPath || entry.url;
      if (blockedPath) {
        blockedPaths[blockedPath] = (blockedPaths[blockedPath] || 0) + 1;
      }
    }

    const isRequest = Boolean(entry.method && entry.url);
    if (isRequest) {
      totalRequests++;

      const cache = (entry.cache || entry.cacheStatus || '').toUpperCase();
      if (cache === 'HIT') cacheHits++;
      else if (cache === 'MISS') cacheMisses++;
      else if (cache === 'REVALIDATE') cacheRevalidates++;

      if (entry.cache || entry.cacheStatus) {
        const rawCache = entry.cache || entry.cacheStatus;
        cacheStatuses[rawCache] = (cacheStatuses[rawCache] || 0) + 1;
      }

      if (typeof entry.responseTime === 'number' && !Number.isNaN(entry.responseTime)) {
        totalResponseTime += entry.responseTime;
        responseTimeCount++;
        if (entry.responseTime > 500) slowRequests++;

        const requestItem = {
          method: entry.method,
          url: entry.url,
          responseTime: entry.responseTime,
          farm: entry.farm,
          renderer: entry.renderer,
          timestamp: entry.timestamp
        };

        if (slowestRequests.length < 10) {
          slowestRequests.push(requestItem);
          slowestRequests.sort((a, b) => b.responseTime - a.responseTime);
        } else if (entry.responseTime > slowestRequests[9].responseTime) {
          slowestRequests[9] = requestItem;
          slowestRequests.sort((a, b) => b.responseTime - a.responseTime);
        }
      }

      const urlKey = entry.url.split('?')[0];
      if (!urlStats[urlKey]) {
        urlStats[urlKey] = { count: 0, totalTime: 0, timeCount: 0 };
      }
      urlStats[urlKey].count++;
      if (typeof entry.responseTime === 'number' && !Number.isNaN(entry.responseTime)) {
        urlStats[urlKey].totalTime += entry.responseTime;
        urlStats[urlKey].timeCount++;
      }
    }

    if (entry.farm) {
      farms[entry.farm] = (farms[entry.farm] || 0) + 1;
    }

    if (entry.renderer) {
      renderers[entry.renderer] = (renderers[entry.renderer] || 0) + 1;
    }

    const hour = getHourBucket(entry);
    if (hour) {
      if (!timeline[hour]) {
        timeline[hour] = { requests: 0, errors: 0, warnings: 0, blocked: 0, hits: 0, misses: 0 };
      }
      if (isRequest) timeline[hour].requests++;
      if (entry.level === 'ERROR') timeline[hour].errors++;
      if (entry.level === 'WARN') timeline[hour].warnings++;
      if (action === 'BLOCK') timeline[hour].blocked++;
      if (entry.cache === 'HIT' || entry.cacheStatus === 'HIT') timeline[hour].hits++;
      if (entry.cache === 'MISS' || entry.cacheStatus === 'MISS') timeline[hour].misses++;
    }

    if (results.length < 50) {
      results.push(entry);
    }

    if (onProgress && totalEvents % 10000 === 0) {
      onProgress({ fileSize, totalEvents, percent: 0 });
    }
  }

  if (onProgress) {
    onProgress({ fileSize, totalEvents, percent: 100 });
  }

  const cacheTotal = cacheHits + cacheMisses + cacheRevalidates;
  const cacheHitRatio = cacheTotal > 0
    ? Math.round((cacheHits / cacheTotal) * 1000) / 10
    : 0;

  const avgResponseTime = responseTimeCount > 0
    ? Math.round((totalResponseTime / responseTimeCount) * 10) / 10
    : 0;

  const topBlockedPaths = Object.entries(blockedPaths)
    .map(([blockedPath, count]) => ({ path: blockedPath, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const sortedFarms = Object.entries(farms)
    .map(([farm, count]) => ({ farm, count }))
    .sort((a, b) => b.count - a.count);

  const sortedRenderers = Object.entries(renderers)
    .map(([renderer, count]) => ({ renderer, count }))
    .sort((a, b) => b.count - a.count);

  const topUrls = Object.entries(urlStats)
    .map(([url, stats]) => ({
      url,
      count: stats.count,
      avgResponseTime: stats.timeCount > 0 ? Math.round((stats.totalTime / stats.timeCount) * 10) / 10 : 0
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const topSlowestRequests = slowestRequests
    .sort((a, b) => b.responseTime - a.responseTime)
    .slice(0, 10);

  const result = {
    summary: {
      totalEvents,
      totalRequests,
      totalErrors,
      totalWarnings,
      allowedRequests,
      blockedRequests,
      cacheHits,
      cacheMisses,
      cacheRevalidates,
      cacheHitRatio,
      avgResponseTime,
      slowRequests
    },
    filterRules: {
      allowed: allowedRequests,
      blocked: blockedRequests,
      topBlockedPaths
    },
    farms: sortedFarms,
    renderers: sortedRenderers,
    cacheStatuses,
    topUrls,
    slowestRequests: topSlowestRequests,
    timeline,
    filterOptions: {
      farms: Object.keys(farms).sort(compareStrings),
      levels: Object.keys(levels).sort(compareStrings),
      filterActions: Object.keys(filterActions).sort(compareStrings),
      cacheStatuses: Object.keys(cacheStatuses).sort(compareStrings)
    },
    results
  };

  if (!onProgress && filePath) {
    setCached(filePath, result);
  }

  return result;
}

/**
 * Analyzes dispatcher log file.
 * @param {string} filePath - Path to dispatcher log file
 * @param {function} onProgress - Optional progress callback
 * @param {Object} options - Analysis options
 * @returns {Promise<Object>} Analysis results
 */
async function analyzeDispatcherLog(filePath, onProgress, options = {}) {
  if (shouldUseWorkerForAnalysis(filePath, options)) {
    return runAnalysisWorker(filePath, onProgress);
  }

  const stream = createDispatcherLogStream(filePath);
  return analyzeDispatcherLogFromStream(stream, filePath, onProgress);
}

/* === Filter Functions === */

const MONTH_NAMES_MAP = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12'
};

/**
 * Robustly parses date inputs (Date, ISO, DD.MM.YYYY, Dispatcher timestamp) into a UTC Date.
 * @param {string|Date} val - Input date
 * @returns {Date|null}
 */
function parseToUtcDate(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return new Date(Date.UTC(
      val.getFullYear(),
      val.getMonth(),
      val.getDate(),
      val.getHours(),
      val.getMinutes(),
      val.getSeconds(),
      val.getMilliseconds()
    ));
  }

  const str = String(val).trim();

  // Dispatcher format: [Day] Mon DD HH:mm:ss YYYY
  const dispMatch = str.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/);
  if (dispMatch) {
    const [, mon, day, hour, min, sec, year] = dispMatch;
    const month = MONTH_NAMES_MAP[mon];
    if (month) {
      const paddedDay = day.padStart(2, '0');
      return new Date(`${year}-${month}-${paddedDay}T${hour}:${min}:${sec}Z`);
    }
  }

  // DD.MM.YYYY [HH:mm:ss]
  const ddMmMatch = str.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}:\d{2}:\d{2}))?/);
  if (ddMmMatch) {
    const time = ddMmMatch[4] || '00:00:00';
    return new Date(`${ddMmMatch[3]}-${ddMmMatch[2]}-${ddMmMatch[1]}T${time}Z`);
  }

  // YYYY-MM-DD [HH:mm:ss] — only when the string carries no zone of its own;
  // this shape drops the offset, so `…-05:00` would otherwise be read as UTC.
  const yyyyMmDdMatch = !hasExplicitTimezone(str) && str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}:\d{2}:\d{2}))?/);
  if (yyyyMmDdMatch) {
    const time = yyyyMmDdMatch[4] || '00:00:00';
    return new Date(`${yyyyMmDdMatch[1]}-${yyyyMmDdMatch[2]}-${yyyyMmDdMatch[3]}T${time}Z`);
  }

  // ISO or JS format
  return parseTimestampAsUtc(str);
}

/**
 * Builds a filter predicate function for dispatcher log entries.
 * @param {Object} filters - Filter criteria
 * @param {string} filters.level - Log level (e.g. ERROR, WARN)
 * @param {string} filters.severity - Log severity alias
 * @param {string} filters.filterAction - Filter action (ALLOW, BLOCK)
 * @param {string} filters.farm - Farm name
 * @param {string} filters.cache - Cache status
 * @param {string} filters.cacheStatus - Cache status alias
 * @param {string} filters.search - Substring or regex to match
 * @param {string|Date} filters.from - Start date bound
 * @param {string|Date} filters.to - End date bound
 * @returns {function(Object): boolean} Filter predicate
 */
function buildDispatcherFilter(filters = {}) {
  const {
    level,
    severity,
    filterAction,
    farm,
    cache,
    cacheStatus,
    search,
    from,
    to,
    renderer
  } = filters;

  const targetLevel = (level || severity) ? String(level || severity).toUpperCase() : null;
  const targetAction = filterAction ? String(filterAction).toUpperCase() : null;
  const targetCache = (cache || cacheStatus) ? String(cache || cacheStatus).toUpperCase() : null;

  let searchRegex = null;
  if (search) {
    const safeCheck = isSafeRegex(search);
    if (!safeCheck.error) {
      try {
        // NOSONAR -- search is checked by isSafeRegex just above; regex search is a documented feature.
        searchRegex = new RegExp(search, 'i');
      } catch {
        searchRegex = null;
      }
    }
  }

  const fromDate = parseToUtcDate(from);
  const toDate = parseToUtcDate(to);

  return (entry) => {
    if (!entry) return false;

    if (targetLevel && targetLevel !== 'ALL') {
      const entryLevel = String(entry.level || '').toUpperCase();
      if (entryLevel !== targetLevel) return false;
    }

    if (targetAction) {
      const entryAction = String(entry.filterAction || entry.action || '').toUpperCase();
      if (entryAction !== targetAction) return false;
    }

    if (farm && entry.farm !== farm) {
      return false;
    }

    // renderer is published as a dispatcher chip and carried on every record;
    // the filter had no branch for it, so selecting one returned every row.
    if (renderer && String(entry.renderer || '') !== String(renderer)) {
      return false;
    }

    if (targetCache) {
      const entryCache = String(entry.cache || entry.cacheStatus || '').toUpperCase();
      if (entryCache !== targetCache) return false;
    }

    if (search) {
      const textToSearch = [entry.message, entry.url, entry.filterPath, entry.rawLine]
        .filter(Boolean)
        .join(' ');
      if (searchRegex) {
        if (!searchRegex.test(textToSearch)) return false;
      } else {
        if (!textToSearch.toLowerCase().includes(String(search).toLowerCase())) return false;
      }
    }

    if (fromDate || toDate) {
      /* parseToUtcDate re-interprets a Date's host-local fields as UTC, so
         passing a stamp that named its own zone shifted the row by the host
         offset (the Cloud Manager CLF form carries +0000: on IST the 23:48:06Z
         row was compared as 05:18:06Z the next day). Trust the instant when the
         line named a zone; rebuild only for zone-less stamps, where
         "wall clock == UTC" is the documented convention. */
      const rawStamp = entry.timestamp || '';
      const parsed = entry.parsedTimestamp;
      const entryDate = parsed instanceof Date && !Number.isNaN(parsed.getTime())
        ? (hasExplicitTimezone(rawStamp) ? parsed : parseToUtcDate(parsed))
        : parseToUtcDate(rawStamp);

      if (entryDate) {
        const entryTime = entryDate.getTime();
        if (fromDate && entryTime < fromDate.getTime()) return false;
        if (toDate && entryTime > toDate.getTime()) return false;
      } else {
        return false;
      }
    }

    return true;
  };
}

/**
 * Counts and extracts matching entries from a stream with pagination.
 * @param {AsyncIterable} stream - Dispatcher log stream
 * @param {Object|function} filters - Filter criteria or predicate function
 * @param {number} page - Page number (1-based)
 * @param {number} perPage - Number of entries per page
 * @returns {Promise<{ total: number, entries: Array<Object> }>}
 */
async function countAndExtractDispatcherEntriesFromStream(stream, filters = {}, page = 1, perPage = 50) {
  const filter = typeof filters === 'function' ? filters : buildDispatcherFilter(filters);
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safePerPage = Math.max(1, Number.parseInt(perPage, 10) || 50);
  const entries = [];
  let skipped = (safePage - 1) * safePerPage;
  let total = 0;

  for await (const entry of stream) {
    if (filter(entry)) {
      total++;
      if (skipped > 0) {
        skipped--;
      } else if (entries.length < safePerPage) {
        entries.push(entry);
      }
    }
  }

  return { total, entries };
}

/**
 * Counts and extracts matching entries from a file with pagination.
 * @param {string} filePath - Path to dispatcher log file
 * @param {Object|function} filters - Filter criteria or predicate function
 * @param {number} page - Page number (1-based)
 * @param {number} perPage - Number of entries per page
 * @returns {Promise<{ total: number, entries: Array<Object> }>}
 */
async function countAndExtractDispatcherEntries(filePath, filters = {}, page = 1, perPage = 50) {
  const stream = createDispatcherLogStream(filePath);
  return countAndExtractDispatcherEntriesFromStream(stream, filters, page, perPage);
}

/**
 * Counts matching dispatcher log entries.
 * @param {string} filePath - Path to dispatcher log file
 * @param {Object|function} filters - Filter criteria
 * @returns {Promise<number>}
 */
async function countMatchingDispatcherEntries(filePath, filters = {}) {
  const stream = createDispatcherLogStream(filePath);
  const filter = typeof filters === 'function' ? filters : buildDispatcherFilter(filters);
  let count = 0;

  for await (const entry of stream) {
    if (filter(entry)) count++;
  }

  return count;
}

/**
 * Extracts a paginated slice of dispatcher entries.
 * @param {string} filePath - Path to dispatcher log file
 * @param {Object|function} filters - Filter criteria
 * @param {number} page - Page number (1-based)
 * @param {number} perPage - Number of entries per page
 * @returns {Promise<{ total: number, entries: Array<Object> }>}
 */
async function extractDispatcherPage(filePath, filters = {}, page = 1, perPage = 50) {
  return countAndExtractDispatcherEntries(filePath, filters, page, perPage);
}

module.exports = {
  shouldUseWorkerForAnalysis,
  analyzeDispatcherLog,
  analyzeDispatcherLogFromStream,
  buildDispatcherFilter,
  countAndExtractDispatcherEntries,
  countAndExtractDispatcherEntriesFromStream,
  countMatchingDispatcherEntries,
  extractDispatcherPage
};

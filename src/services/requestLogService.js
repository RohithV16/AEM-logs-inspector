const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { createRequestLogStream } = require('../parser');
const { getCached, setCached } = require('../utils/analysisCache');
const { STREAM_THRESHOLD } = require('../utils/constants');
const { hasExplicitTimezone, parseTimestampAsUtc } = require('../utils/dates');
const { toNumericBound } = require('../utils/filters');
const { getHourBucket } = require('./correlationService');

/* === Core Analysis === */

/**
 * Analyzes AEM request logs, collecting metrics on HTTP methods, status codes,
 * response times, and request patterns.
 * @param {string} filePath - Path to the request log file
 * @param {function} onProgress - Optional callback for progress updates
 * @returns {Promise<Object>} Analysis results with summary, filter options, results, and timelines
 */
function shouldUseWorkerForAnalysis(filePath, options = {}) {
  if (options.disableWorker) return false;
  return fs.statSync(filePath).size > STREAM_THRESHOLD;
}

function runAnalysisWorker(filePath, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '../workers/analyzeWorker.js'), {
      workerData: { service: 'request', filePath }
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

async function analyzeRequestLogFromStream(stream, filePath, onProgress) {
  if (!onProgress) {
    const cached = getCached(filePath);
    if (cached) return cached;
  }

  const fileSize = fs.statSync(filePath).size;

  const methods = {};
  const statuses = {};
  const pods = {};
  const urls = {};
  const clientIps = {};
  const responseTimes = [];
  let totalRequests = 0;
  let totalResponseTime = 0;
  let totalBytes = 0;
  let slowRequests = 0;
  const timeline = {};

  for await (const entry of stream) {
    totalRequests++;

    if (entry.method) {
      methods[entry.method] = (methods[entry.method] || 0) + 1;
    }

    if (entry.status) {
      statuses[entry.status] = (statuses[entry.status] || 0) + 1;
    }

    /* Latency belongs to the record, not to its HTTP status. An access log line
       may carry a duration while the status field is "-" (upstream answered
       nothing), and the per-hour timeline already counts those as slow; gating
       the summary on the status reported 0 ms for every such request. */
    if (typeof entry.responseTime === 'number' && !isNaN(entry.responseTime)) {
      const responseTime = entry.responseTime;
      responseTimes.push(responseTime);
      totalResponseTime += responseTime;
      if (responseTime > 1000) slowRequests++;
    }

    if (entry.pod) {
      pods[entry.pod] = (pods[entry.pod] || 0) + 1;
    }

    // Access logs carry the client IP and the response size; both are only
    // available there, so they are counted when present.
    if (entry.clientIp) {
      clientIps[entry.clientIp] = (clientIps[entry.clientIp] || 0) + 1;
    }
    if (Number(entry.bytes || 0) > 0) {
      totalBytes += Number(entry.bytes);
    }

    /* Strip query strings to group requests by endpoint.
       /api/users?id=123 and /api/users?id=456 are the same endpoint. */
    if (entry.url) {
      const urlKey = entry.url.split('?')[0];
      urls[urlKey] = (urls[urlKey] || 0) + 1;
    }

    if (entry.timestamp || entry.rawTimestamp) {
      // Canonical hourly axis, the same function the batch and filter paths use.
      // Slicing 14 characters was correct for raw CLF ("29/Mar/2026:00") but the
      // parser now emits ISO, so it produced "2026-03-29T00:" — a key nothing
      // else in the API emitted.
      const hour = getHourBucket(entry.rawTimestamp || entry.timestamp);
      if (hour) {
        if (!timeline[hour]) timeline[hour] = { requests: 0, errors: 0, slow: 0 };
        timeline[hour].requests++;
        if (entry.status >= 400) timeline[hour].errors++;
        if (Number(entry.responseTime || 0) > 1000) timeline[hour].slow++;
      }
    }

    if (onProgress && totalRequests % 10000 === 0) {
      onProgress({ fileSize, totalRequests, percent: 0 });
    }
  }

  if (onProgress) onProgress({ fileSize, totalRequests, percent: 100 });

  /* Calculate response time percentiles after sorting.
     Percentiles help identify latency outliers that average would mask -
     p99 is particularly important for SLA compliance.
     Nearest-rank: the p-th percentile is the ceil(p*n)-th smallest value, so
     Math.floor(n*p) must not be used directly — it returns rank floor(n*p)+1
     and reports p95 as the maximum for any file with <= 20 timed records. */
  responseTimes.sort((a, b) => a - b);
  const nearestRank = (sorted, p) => {
    // No timed record means "not measured": null, not a measured 0 ms. A log
    // without a duration column used to report p50 0 next to real rows.
    if (!sorted.length) return null;
    const rank = Math.ceil(p * sorted.length) - 1;
    return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
  };
  const avgResponseTime = responseTimes.length > 0 ? Math.round(totalResponseTime / responseTimes.length) : null;
  const p50 = nearestRank(responseTimes, 0.5);
  const p95 = nearestRank(responseTimes, 0.95);
  const p99 = nearestRank(responseTimes, 0.99);

  const result = {
    summary: {
      totalRequests,
      avgResponseTime,
      slowRequests,
      totalBytes,
      p50ResponseTime: p50,
      p95ResponseTime: p95,
      p99ResponseTime: p99
    },
    filterOptions: {
      methods: Object.keys(methods).sort(),
      statuses: Object.keys(statuses).map(s => parseInt(s)).sort((a, b) => a - b),
      pods: Object.keys(pods).sort(),
      clientIps: Object.keys(clientIps).sort()
    },
    results: Object.entries(urls).map(([url, count]) => ({ url, count })).sort((a, b) => b.count - a.count),
    methods,
    statuses,
    pods,
    timeline
  };

  if (!onProgress) {
    setCached(filePath, result);
  }

  return result;
}

async function analyzeRequestLog(filePath, onProgress, options = {}) {
  if (shouldUseWorkerForAnalysis(filePath, options)) {
    return runAnalysisWorker(filePath, onProgress);
  }

  const stream = createRequestLogStream(filePath);
  return analyzeRequestLogFromStream(stream, filePath, onProgress);
}

/* === Filter Functions === */

/**
 * Builds a filter function for request log entries.
 * @param {Object} filters - Filter parameters
 * @param {string} filters.method - HTTP method (GET, POST, etc.)
 * @param {number} filters.status - HTTP status code
 * @param {string} filters.pod - Pod identifier
 * @param {number} filters.minTime - Minimum response time (ms)
 * @param {number} filters.maxTime - Maximum response time (ms)
 * @returns {function} Filter function that returns true for matching entries
 */
function buildRequestFilter(filters = {}) {
  const { method, status, pod, minTime, maxTime, search, clientIp } = filters;
  /* A supplied bound of 0 is a bound: `if (targetMaxTime && …)` read it as
     "no filter", so `maxTime: 0` answered the whole file while the batch
     matcher answered only the 0 ms rows (see utils/filters.toNumericBound). */
  const targetStatus = toNumericBound(status);
  const targetMinTime = toNumericBound(minTime);
  const targetMaxTime = toNumericBound(maxTime);
  /* Trim and lowercase once: the term used to be compared with `entry.url`
     only, so a search for a pod, a client IP, a method or a status the row
     renders (and the batch matcher searches through buildSearchText) returned
     no rows with success:true. */
  const searchTerm = search === undefined || search === null ? '' : String(search).trim().toLowerCase();

  /* Pre-normalize date filters to ensure consistent UTC-based comparison.
     Delegate to the shared helper: a zone-less bound means UTC whether it is
     "T" or space separated, and an RFC-1123 bound is parsed instead of being
     mangled into "...GMTZ" (which silently dropped the bound). */
  const parseFilterDate = (dateStr) => {
    if (!dateStr) return null;
    return parseTimestampAsUtc(dateStr);
  };

  const parseLogDate = (timestamp) => {
    if (!timestamp) return null;
    // The parser normalises request/access stamps to ISO ("2026-03-29T00:00:01");
    // it keeps the original CLF text in `rawTimestamp` and only leaves `timestamp`
    // in CLF form when the zone could not be read. Accept both, otherwise a
    // from/to bound never matched an ISO stamp and every row slipped through.
    const match = timestamp.match(/^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}:\d{2}:\d{2})/);
    if (match) {
      const months = { Jan:"01", Feb:"02", Mar:"03", Apr:"04", May:"05", Jun:"06", Jul:"07", Aug:"08", Sep:"09", Oct:"10", Nov:"11", Dec:"12" };
      return new Date(`${match[3]}-${months[match[2]]}-${match[1]}T${match[4]}Z`);
    }
    return parseTimestampAsUtc(timestamp);
  };

  const fromDate = parseFilterDate(filters.from);
  const toDate = parseFilterDate(filters.to);

  return (entry) => {
    if (process.env.DEBUG_FILTERS) console.log('Filtering Request Entry:', entry.timestamp, 'Filters:', JSON.stringify(filters));
    
    if (method && entry.method !== method) {
      if (process.env.DEBUG_FILTERS) console.log('Mismatch: method', entry.method, '!==', method);
      return false;
    }
    if (targetStatus !== null && entry.status !== targetStatus) {
      if (process.env.DEBUG_FILTERS) console.log('Mismatch: status', entry.status, '!==', targetStatus);
      return false;
    }
    if (pod && entry.pod !== pod) {
      if (process.env.DEBUG_FILTERS) console.log('Mismatch: pod', entry.pod, '!==', pod);
      return false;
    }
    if (clientIp && entry.clientIp !== clientIp) {
      return false;
    }
    if (targetMinTime !== null && Number(entry.responseTime || 0) < targetMinTime) {
      if (process.env.DEBUG_FILTERS) console.log('Mismatch: minTime', entry.responseTime, '<', targetMinTime);
      return false;
    }
    if (targetMaxTime !== null && Number(entry.responseTime || 0) > targetMaxTime) {
      if (process.env.DEBUG_FILTERS) console.log('Mismatch: maxTime', entry.responseTime, '>', targetMaxTime);
      return false;
    }

    if (fromDate || toDate) {
      const entryDate = parseLogDate(entry.timestamp);
      if (entryDate) {
        const entryTime = entryDate.getTime();
        if (fromDate && entryTime < fromDate.getTime()) {
          if (process.env.DEBUG_FILTERS) console.log('Mismatch: fromDate', entryDate.toISOString(), '<', fromDate.toISOString());
          return false;
        }
        if (toDate && entryTime > toDate.getTime()) {
          if (process.env.DEBUG_FILTERS) console.log('Mismatch: toDate', entryDate.toISOString(), '>', toDate.toISOString());
          return false;
        }
      } else {
        if (process.env.DEBUG_FILTERS) console.log('Mismatch: entryDate unparseable', entry.timestamp);
      }
    }

    if (searchTerm) {
      /* Same field set the batch matcher builds for these rows (buildSearchText):
         the request/access row renders method, status, client IP, pod and user
         agent, so all of them are searchable, and a record whose URL is "-"
         contributes no text instead of bypassing the filter (the old
         `search && entry.url &&` guard let every URL-less row through, so a
         search matched rows that did not contain the term). */
      const searchText = [
        entry.timestamp,
        entry.url,
        entry.method,
        entry.status,
        entry.responseTime,
        entry.clientIp,
        entry.pod,
        entry.host,
        entry.cache,
        entry.userAgent,
        entry.requestId,
        entry.pop,
        entry.clientCountry,
        entry.clientRegion,
        entry.contentType
      ]
        .filter(value => value !== null && value !== undefined && value !== '')
        .join(' ')
        .toLowerCase();
      if (!searchText.includes(searchTerm)) {
        if (process.env.DEBUG_FILTERS) console.log('Mismatch: search');
        return false;
      }
    }
    
    return true;
  };
}

/**
 * Counts request log entries matching the given filters.
 * @param {string} filePath - Path to the request log file
 * @param {Object} filters - Filter criteria
 * @returns {Promise<number>} Count of matching entries
 */
async function countMatchingRequestEntries(filePath, filters = {}) {
  const stream = createRequestLogStream(filePath);
  const filter = buildRequestFilter(filters);
  let count = 0;

  for await (const entry of stream) {
    if (filter(entry)) count++;
  }

  return count;
}

/**
 * Extracts a paginated subset of matching request log entries.
 * @param {string} filePath - Path to the request log file
 * @param {Object} filters - Filter criteria
 * @param {number} page - Page number (1-indexed)
 * @param {number} pageSize - Number of entries per page
 * @returns {Promise<Object>} Object with entries array and total count
 */
async function extractRequestPage(filePath, filters = {}, page = 1, pageSize = 50) {
  const stream = createRequestLogStream(filePath);
  const filter = buildRequestFilter(filters);
  const entries = [];
  let skipped = (page - 1) * pageSize;
  let pageCount = 0;

  for await (const entry of stream) {
    if (filter(entry)) {
      if (skipped > 0) {
        skipped--;
      } else if (entries.length < pageSize) {
        entries.push(entry);
      }
      pageCount++;
    }
  }

  return { entries, total: pageCount };
}

/**
 * Counts and extracts entries in a single pass - more efficient than separate calls.
 * @param {string} filePath - Path to the request log file
 * @param {Object} filters - Filter criteria
 * @param {number} page - Page number (1-indexed)
 * @param {number} pageSize - Number of entries per page
 * @returns {Promise<Object>} Object with entries array and total count
 */
async function countAndExtractRequestEntries(filePath, filters = {}, page = 1, pageSize = 50) {
  const stream = createRequestLogStream(filePath);
  return countAndExtractRequestEntriesFromStream(stream, filters, page, pageSize);
}

async function countAndExtractRequestEntriesFromStream(stream, filters = {}, page = 1, pageSize = 50) {
  const filter = buildRequestFilter(filters);
  const entries = [];
  let skipped = (page - 1) * pageSize;
  let totalCount = 0;

  for await (const entry of stream) {
    if (filter(entry)) {
      totalCount++;
      if (skipped > 0) {
        skipped--;
      } else if (entries.length < pageSize) {
        entries.push(entry);
      }
    }
  }

  return { entries, total: totalCount };
}

module.exports = {
  analyzeRequestLog,
  analyzeRequestLogFromStream,
  buildRequestFilter,
  countMatchingRequestEntries,
  extractRequestPage,
  countAndExtractRequestEntries,
  countAndExtractRequestEntriesFromStream
};

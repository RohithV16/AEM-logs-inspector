const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { createHttpdErrorLogStream } = require('../parser');
const { normalizeMessage } = require('../grouper');
const { getCached, setCached } = require('../utils/analysisCache');
const { STREAM_THRESHOLD } = require('../utils/constants');
const { hasExplicitTimezone, parseTimestampAsUtc } = require('../utils/dates');
const { isSafeRegex } = require('../utils/regex');
const { getHourBucket: canonicalHourBucket } = require('./correlationService');
const { compareStrings } = require('../utils/sort');

/* === Core Analysis === */

/**
 * Determines whether worker thread should be used for HTTPD error log analysis.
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
 * Spawns worker thread for HTTPD error log analysis.
 * @param {string} filePath - Path to log file
 * @param {function} onProgress - Progress callback
 * @returns {Promise<Object>} Analysis results
 */
function runAnalysisWorker(filePath, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '../workers/analyzeWorker.js'), {
      workerData: { service: 'httpderror', filePath }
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

/**
 * Derives an hourly bucket string (YYYY-MM-DD HH) from an HTTPD error log entry.
 * The bucket is the wall clock written in the line, derived by the single
 * canonical helper — same as request/access/CDN/dispatcher/error-log. Building
 * it from Date getters made the key depend on the host zone: a line written
 * 02:30 on a spring-forward day fell into hour 03 on Europe/Berlin hosts and
 * hour 02 everywhere else, so the same bundle produced different timelines on
 * CI and on a developer machine (and could not be joined with other log types).
 * @param {Object} entry - Parsed HTTPD error log entry
 * @returns {string|null} Hourly key or null if unparseable
 */
function getHourBucket(entry) {
  if (!entry || !entry.timestamp) return null;
  return canonicalHourBucket(entry.timestamp);
}

/**
 * Analyzes HTTPD error logs from an async stream.
 * @param {AsyncIterable} stream - Stream yielding parsed HTTPD error entries
 * @param {string} filePath - Path to the HTTPD error log file
 * @param {function} onProgress - Optional callback for progress updates
 * @returns {Promise<Object>} Analysis results
 */
async function analyzeHttpdErrorLogFromStream(stream, filePath, onProgress) {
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

  let totalEntries = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalNotices = 0;
  let totalInfo = 0;
  let totalDebug = 0;

  const uniqueErrorCodes = new Set();
  const uniqueClients = new Set();
  const uniqueModules = new Set();

  const levels = {};
  const modulesMap = {};
  const errorCodesMap = {};
  const clientIpsMap = {};
  const groupedMessages = {};
  const timeline = {};
  const results = [];

  for await (const entry of stream) {
    totalEntries++;

    const lvl = String(entry.level || 'unknown').toLowerCase();
    levels[lvl] = (levels[lvl] || 0) + 1;

    const isError = ['emerg', 'alert', 'crit', 'error'].includes(lvl);
    const isWarn = ['warn', 'warning'].includes(lvl);
    const isNotice = lvl === 'notice';
    const isInfo = lvl === 'info';
    const isDebug = lvl === 'debug' || lvl.startsWith('trace');

    if (isError) totalErrors++;
    else if (isWarn) totalWarnings++;
    else if (isNotice) totalNotices++;
    else if (isInfo) totalInfo++;
    else if (isDebug) totalDebug++;

    if (entry.module) {
      uniqueModules.add(entry.module);
      modulesMap[entry.module] = (modulesMap[entry.module] || 0) + 1;
    }

    if (entry.errorCode) {
      uniqueErrorCodes.add(entry.errorCode);
      errorCodesMap[entry.errorCode] = (errorCodesMap[entry.errorCode] || 0) + 1;
    }

    if (entry.clientIp) {
      uniqueClients.add(entry.clientIp);
      clientIpsMap[entry.clientIp] = (clientIpsMap[entry.clientIp] || 0) + 1;
    }

    const normalized = normalizeMessage(entry.message || '');
    const groupKey = `${entry.errorCode || ''}:::${entry.module || ''}:::${lvl}:::${normalized}`;

    if (!groupedMessages[groupKey]) {
      groupedMessages[groupKey] = {
        message: normalized,
        count: 0,
        level: entry.level,
        module: entry.module || null,
        errorCode: entry.errorCode || null,
        firstOccurrence: entry.timestamp,
        lastOccurrence: entry.timestamp,
        examples: []
      };
    }

    groupedMessages[groupKey].count++;
    groupedMessages[groupKey].lastOccurrence = entry.timestamp;
    if (groupedMessages[groupKey].examples.length < 3) {
      groupedMessages[groupKey].examples.push({
        timestamp: entry.timestamp,
        clientIp: entry.clientIp || null,
        pid: entry.pid || null,
        tid: entry.tid || null,
        rawLine: entry.rawLine || ''
      });
    }

    const hour = getHourBucket(entry);
    if (hour) {
      if (!timeline[hour]) {
        timeline[hour] = { total: 0, errors: 0, warnings: 0, notices: 0, info: 0, debug: 0 };
      }
      timeline[hour].total++;
      if (isError) timeline[hour].errors++;
      else if (isWarn) timeline[hour].warnings++;
      else if (isNotice) timeline[hour].notices++;
      else if (isInfo) timeline[hour].info++;
      else if (isDebug) timeline[hour].debug++;
    }

    if (results.length < 50) {
      results.push(entry);
    }

    if (onProgress && totalEntries % 10000 === 0) {
      onProgress({ fileSize, totalEntries, percent: 0 });
    }
  }

  if (onProgress) {
    onProgress({ fileSize, totalEntries, percent: 100 });
  }

  const sortedModules = Object.entries(modulesMap)
    .map(([module, count]) => ({ module, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const sortedErrorCodes = Object.entries(errorCodesMap)
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const sortedClientIps = Object.entries(clientIpsMap)
    .map(([ip, count]) => ({ ip, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const sortedGroupedMessages = Object.values(groupedMessages)
    .sort((a, b) => b.count - a.count);

  const result = {
    summary: {
      totalEntries,
      totalErrors,
      totalWarnings,
      totalNotices,
      totalInfo,
      totalDebug,
      uniqueErrorCodes: uniqueErrorCodes.size,
      uniqueClients: uniqueClients.size,
      uniqueModules: uniqueModules.size
    },
    levels,
    modules: sortedModules,
    errorCodes: sortedErrorCodes,
    clientIps: sortedClientIps,
    groupedMessages: sortedGroupedMessages,
    timeline,
    filterOptions: {
      levels: Object.keys(levels).sort(compareStrings),
      modules: Object.keys(modulesMap).sort(compareStrings),
      errorCodes: Object.keys(errorCodesMap).sort(compareStrings),
      clientIps: Object.keys(clientIpsMap).sort(compareStrings)
    },
    results
  };

  if (!onProgress && filePath) {
    setCached(filePath, result);
  }

  return result;
}

/**
 * Analyzes HTTPD error log file.
 * @param {string} filePath - Path to HTTPD error log file
 * @param {function} onProgress - Optional progress callback
 * @param {Object} options - Analysis options
 * @returns {Promise<Object>} Analysis results
 */
async function analyzeHttpdErrorLog(filePath, onProgress, options = {}) {
  if (shouldUseWorkerForAnalysis(filePath, options)) {
    return runAnalysisWorker(filePath, onProgress);
  }

  const stream = createHttpdErrorLogStream(filePath);
  return analyzeHttpdErrorLogFromStream(stream, filePath, onProgress);
}

/* === Filter Functions === */

const MONTH_NAMES_MAP = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12'
};

/**
 * Robustly parses date inputs (Date, ISO, DD.MM.YYYY, HTTPD error log timestamp) into a UTC Date.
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

  const str = String(val).replace(/^\[|\]$/g, '').trim();

  // HTTPD error log format: [Day] Mon DD HH:mm:ss[.microsec] YYYY
  const httpdMatch = str.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s+(\d{4})$/);
  if (httpdMatch) {
    const [, mon, day, hour, min, sec, microsec, year] = httpdMatch;
    const month = MONTH_NAMES_MAP[mon];
    if (month) {
      const paddedDay = day.padStart(2, '0');
      const millis = microsec ? '.' + microsec.slice(0, 3) : '';
      return new Date(`${year}-${month}-${paddedDay}T${hour}:${min}:${sec}${millis}Z`);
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
 * Builds a filter predicate function for HTTPD error log entries.
 * @param {Object} filters - Filter criteria
 * @param {string} filters.level - Log level (e.g. error, warn)
 * @param {string} filters.severity - Log severity alias
 * @param {string} filters.module - Apache module name
 * @param {string} filters.errorCode - Apache error code (e.g. AH00124)
 * @param {string} filters.code - Error code alias
 * @param {string} filters.clientIp - Client IP address
 * @param {string} filters.ip - Client IP alias
 * @param {string} filters.search - Substring or regex to match
 * @param {string|Date} filters.from - Start date bound
 * @param {string|Date} filters.to - End date bound
 * @returns {function(Object): boolean} Filter predicate
 */
function buildHttpdErrorFilter(filters = {}) {
  const {
    level,
    severity,
    module,
    errorCode,
    code,
    clientIp,
    ip,
    search,
    from,
    to
  } = filters;

  const targetLevel = (level || severity) ? String(level || severity).toLowerCase() : null;
  const targetModule = module ? String(module).toLowerCase() : null;
  const targetErrorCode = (errorCode || code) ? String(errorCode || code).toUpperCase() : null;
  const targetClientIp = (clientIp || ip) ? String(clientIp || ip).trim() : null;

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

    if (targetLevel && targetLevel !== 'all') {
      const entryLevel = String(entry.level || '').toLowerCase();
      if (entryLevel !== targetLevel) return false;
    }

    if (targetModule && targetModule !== 'all') {
      const entryModule = String(entry.module || '').toLowerCase();
      if (entryModule !== targetModule) return false;
    }

    if (targetErrorCode && targetErrorCode !== 'ALL') {
      const entryCode = String(entry.errorCode || '').toUpperCase();
      if (entryCode !== targetErrorCode) return false;
    }

    if (targetClientIp && String(targetClientIp).toUpperCase() !== 'ALL') {
      if (entry.clientIp !== targetClientIp) return false;
    }

    if (search) {
      const textToSearch = [entry.message, entry.errorCode, entry.rawLine]
        .filter(Boolean)
        .join(' ');
      if (searchRegex) {
        if (!searchRegex.test(textToSearch)) return false;
      } else {
        if (!textToSearch.toLowerCase().includes(String(search).toLowerCase())) return false;
      }
    }

    if (fromDate || toDate) {
      const entryDate = parseToUtcDate(entry.parsedTimestamp || entry.timestamp);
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
 * Counts and extracts matching HTTPD error entries from a stream with pagination.
 * @param {AsyncIterable} stream - HTTPD error log stream
 * @param {Object|function} filters - Filter criteria or predicate function
 * @param {number} page - Page number (1-based)
 * @param {number} perPage - Number of entries per page
 * @returns {Promise<{ total: number, entries: Array<Object> }>}
 */
async function countAndExtractHttpdErrorEntriesFromStream(stream, filters = {}, page = 1, perPage = 50) {
  const filter = typeof filters === 'function' ? filters : buildHttpdErrorFilter(filters);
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
 * Counts and extracts matching HTTPD error entries from a file with pagination.
 * @param {string} filePath - Path to HTTPD error log file
 * @param {Object|function} filters - Filter criteria or predicate function
 * @param {number} page - Page number (1-based)
 * @param {number} perPage - Number of entries per page
 * @returns {Promise<{ total: number, entries: Array<Object> }>}
 */
async function countAndExtractHttpdErrorEntries(filePath, filters = {}, page = 1, perPage = 50) {
  const stream = createHttpdErrorLogStream(filePath);
  return countAndExtractHttpdErrorEntriesFromStream(stream, filters, page, perPage);
}

/**
 * Counts matching HTTPD error log entries.
 * @param {string} filePath - Path to HTTPD error log file
 * @param {Object|function} filters - Filter criteria
 * @returns {Promise<number>}
 */
async function countMatchingHttpdErrorEntries(filePath, filters = {}) {
  const stream = createHttpdErrorLogStream(filePath);
  const filter = typeof filters === 'function' ? filters : buildHttpdErrorFilter(filters);
  let count = 0;

  for await (const entry of stream) {
    if (filter(entry)) count++;
  }

  return count;
}

/**
 * Extracts a paginated slice of HTTPD error entries.
 * @param {string} filePath - Path to HTTPD error log file
 * @param {Object|function} filters - Filter criteria
 * @param {number} page - Page number (1-based)
 * @param {number} perPage - Number of entries per page
 * @returns {Promise<{ total: number, entries: Array<Object> }>}
 */
async function extractHttpdErrorPage(filePath, filters = {}, page = 1, perPage = 50) {
  return countAndExtractHttpdErrorEntries(filePath, filters, page, perPage);
}

module.exports = {
  shouldUseWorkerForAnalysis,
  runAnalysisWorker,
  getHourBucket,
  parseToUtcDate,
  analyzeHttpdErrorLog,
  analyzeHttpdErrorLogFromStream,
  buildHttpdErrorFilter,
  countAndExtractHttpdErrorEntries,
  countAndExtractHttpdErrorEntriesFromStream,
  countMatchingHttpdErrorEntries,
  extractHttpdErrorPage
};

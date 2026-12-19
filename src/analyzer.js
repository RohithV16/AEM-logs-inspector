/* === Core Analysis Functions === */
const { parseLogFile, parseAllLevels, parseTimestamp, createLogStream, createRequestLogStream, createCDNLogStream, detectLogType } = require('./parser');
const { categorizeError } = require('./categorizer');
const fs = require('fs');

const { normalizeMessage, groupEntries, groupEntriesStream, getSummaryFromEntries, getSummaryStream } = require('./grouper');
const { hasExplicitTimezone } = require('./utils/dates');
const { exportToCSV, exportToJSON, generatePDFSummary } = require('./exporter');
const errorLogService = require('./services/errorLogService');
const { extractExceptionNames } = errorLogService;
const requestLogService = require('./services/requestLogService');
const cdnLogService = require('./services/cdnLogService');
const dispatcherLogService = require('./services/dispatcherLogService');
const httpdErrorLogService = require('./services/httpdErrorLogService');
const { isSafeRegex } = require('./utils/regex');
const { getHourBucket } = require('./services/correlationService');

/**
 * Analyzes AEM error log file - shorthand for parse + group workflow
 * Filters to ERROR/WARN entries and groups by normalized message
 * @param {string} filePath - Path to error log
 * @returns {Array} Grouped error entries sorted by frequency
 */
function analyzeLogFile(filePath) {
  const entries = parseLogFile(filePath);
  return groupEntries(entries);
}

/**
 * Gets summary statistics for an error log file
 * @param {string} filePath - Path to error log
 * @returns {Object} Summary with error/warning counts
 */
function getSummary(filePath) {
  const entries = parseLogFile(filePath);
  return getSummaryFromEntries(entries);
}

/* === Filtering Functions === */

/**
 * Filters log entries by timestamp range
 * @param {Array} entries - Log entries to filter
 * @param {Date} startDate - Optional start of range
 * @param {Date} endDate - Optional end of range
 * @returns {Array} Filtered entries
 */
function filterByDateRange(entries, startDate, endDate) {
  if (!startDate && !endDate) return entries;
  
  return entries.filter(entry => {
    const entryDate = entry.timestamp ? new Date(entry.timestamp) : null;
    if (!entryDate) return false;
    if (startDate && entryDate < startDate) return false;
    if (endDate && entryDate > endDate) return false;
    return true;
  });
}

/**
 * Filters entries by Java logger class name pattern
 * @param {Array} entries - Log entries
 * @param {string} loggerPattern - Regex pattern to match logger
 * @returns {Object} {entries, error} - Filtered results or error message
 */
function filterByLogger(entries, loggerPattern) {
  const validation = isSafeRegex(loggerPattern);
  if (validation && validation.error) {
    return { entries: [], error: validation.error };
  }
  
  const regex = new RegExp(loggerPattern, 'i');
  const filtered = entries.filter(e => e.logger && regex.test(e.logger));
  return { entries: filtered, error: null };
}

/**
 * Filters entries by thread name pattern
 * @param {Array} entries - Log entries
 * @param {string} threadPattern - Regex pattern to match thread
 * @returns {Object} {entries, error}
 */
function filterByThread(entries, threadPattern) {
  const validation = isSafeRegex(threadPattern);
  if (validation && validation.error) {
    return { entries: [], error: validation.error };
  }
  
  const regex = new RegExp(threadPattern, 'i');
  const filtered = entries.filter(e => e.thread && regex.test(e.thread));
  return { entries: filtered, error: null };
}

/**
 * Filters entries by message content using regex
 * @param {Array} entries - Log entries
 * @param {string} regexPattern - Regex to search in message
 * @returns {Object} {entries, error}
 */
function filterByRegex(entries, regexPattern) {
  const validation = isSafeRegex(regexPattern);
  if (validation && validation.error) {
    return { entries: [], error: validation.error };
  }
  
  const regex = new RegExp(regexPattern, 'i');
  const filtered = entries.filter(e => e.message && regex.test(e.message));
  return { entries: filtered, error: null };
}

/* === Package Grouping === */
// Extracts top-level package from fully-qualified Java class names
// e.g., "org.apache.sling.api.ServletResolver" -> "org.apache.sling"

function cleanLoggerName(logger) {
  if (!logger) return '';
  return String(logger).replace(/^(?:sling-default-\d+-|qtp\d+-\d+-|oak-repository-executor-\d+-|\[[^\]]+\]\s+)/, '');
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

function createEmptyErrorFilterStats() {
  return {
    loggers: {},
    threads: {},
    packages: {},
    exceptions: {},
    httpMethods: {},
    packageThreads: {},
    packageExceptions: {},
    categories: {},
    pods: {},
    timeline: {},
    hourlyHeatmap: {
      heatmap: {},
      days: new Set()
    }
  };
}

function addCount(bucket, key, amount = 1) {
  if (!key) return;
  bucket[key] = (bucket[key] || 0) + amount;
}

function collectErrorFilterStats(stats, entry) {
  const pkg = derivePackageGroup(entry.logger);
  

  if (entry.logger) {
    addCount(stats.loggers, entry.logger);
    if (pkg) addCount(stats.packages, pkg);
  }
  if (entry.httpMethod) {
    addCount(stats.httpMethods, entry.httpMethod);
  }

  const packageToken = entry.instanceId || entry.thread;
  if (packageToken) {
    if (entry.thread) addCount(stats.threads, entry.thread);
    if (entry.instanceId) addCount(stats.pods, entry.instanceId);
    if (pkg) {
      if (!stats.packageThreads[pkg]) stats.packageThreads[pkg] = {};
      addCount(stats.packageThreads[pkg], packageToken);
    }
  }

  const exceptionNames = [
    ...extractExceptionNames(entry.message),
    ...extractExceptionNames(entry.stackTrace)
  ];
  const uniqueExceptions = [...new Set(exceptionNames)];

  uniqueExceptions.forEach((exceptionName) => {
    addCount(stats.exceptions, exceptionName);
    if (pkg) {
      if (!stats.packageExceptions[pkg]) stats.packageExceptions[pkg] = {};
      addCount(stats.packageExceptions[pkg], exceptionName);
    }
  });

  if (entry.level === 'ERROR' || entry.level === 'WARN') {
    const category = categorizeError(entry.message, entry.logger);
    addCount(stats.categories, category);
  }

  if (entry.timestamp) {
    /* Canonical hourly axis, shared with the request/access/CDN paths and the
       batch pipeline. Slicing the raw line keyed the AEM dialect "05.04.2026 00"
       and ISO "2026-03-29T00", so an error log's trend and heatmap could not be
       lined up with the same instant in any other log type. */
    const hour = getHourBucket(entry.timestamp);
    if (hour) {
      if (!stats.timeline[hour]) stats.timeline[hour] = { ERROR: 0, WARN: 0, total: 0 };
      stats.timeline[hour].total++;
      if (entry.level === 'ERROR') stats.timeline[hour].ERROR++;
      if (entry.level === 'WARN') stats.timeline[hour].WARN++;

      const date = hour.slice(0, 10);
      const hourNumber = Number(hour.slice(-2));
      stats.hourlyHeatmap.days.add(date);
      if (!stats.hourlyHeatmap.heatmap[hourNumber]) stats.hourlyHeatmap.heatmap[hourNumber] = {};
      if (!stats.hourlyHeatmap.heatmap[hourNumber][date]) stats.hourlyHeatmap.heatmap[hourNumber][date] = 0;
      stats.hourlyHeatmap.heatmap[hourNumber][date]++;
    }
  }
}

function buildErrorFilterStats(entries = []) {
  const stats = createEmptyErrorFilterStats();
  for (const entry of entries) {
    collectErrorFilterStats(stats, entry);
  }
  return {
    ...stats,
    hourlyHeatmap: {
      heatmap: stats.hourlyHeatmap.heatmap,
      days: Array.from(stats.hourlyHeatmap.days).sort()
    }
  };
}

/**
 * Filters entries by Java package (supports subpackages via prefix matching)
 * @param {Array} entries - Log entries
 * @param {Array} packagePatterns - Array of package names to match
 * @returns {Object} {entries, error}
 */
function filterByPackage(entries, packagePatterns) {
  if (!packagePatterns || packagePatterns.length === 0) {
    return { entries, error: null };
  }
  
  const filtered = entries.filter(e => {
    if (!e.logger) return false;
    const entryPkg = derivePackageGroup(e.logger);
    if (!entryPkg) return false;
    // Support both exact match and subpackage matching (org.apache matches org.apache.sling)
    return packagePatterns.some(p => entryPkg === p || entryPkg.startsWith(p + '.'));
  });
  
  return { entries: filtered, error: null };
}

/* === Distribution & Timeline Analysis === */

/**
 * Generates hourly timeline of errors/warnings for trend analysis
 * @param {Array} entries - Log entries
 * @returns {Object} Timeline keyed by hour (YYYY-MM-DD HH)
 */
function getTimelineData(entries) {
  const timeline = {};
  
  for (const entry of entries) {
    if (entry.timestamp) {
      const hour = getHourBucket(entry.timestamp);
      if (!hour) continue;
      if (!timeline[hour]) timeline[hour] = { ERROR: 0, WARN: 0, total: 0 };
      timeline[hour].total++;
      if (entry.level === 'ERROR') timeline[hour].ERROR++;
      if (entry.level === 'WARN') timeline[hour].WARN++;
    }
  }
  
  return timeline;
}

/**
 * Gets distribution of log entries by logger class
 * Useful for identifying which components generate most errors
 * @param {Array} entries - Log entries
 * @returns {Array} Sorted array of {logger, count}
 */
function getLoggerDistribution(entries) {
  const loggers = {};
  
  for (const entry of entries) {
    if (entry.logger) {
      loggers[entry.logger] = (loggers[entry.logger] || 0) + 1;
    }
  }
  
  return Object.entries(loggers)
    .map(([logger, count]) => ({ logger, count }))
    .sort((a, b) => b.count - a.count);
}

/* === Streaming Analysis === */

/**
 * Analyzes large log files with progress callback
 * Processes in streaming fashion to avoid memory issues
 * @param {string} filePath - Path to log file
 * @param {Function} onProgress - Optional callback for progress updates
 * @returns {Array} All parsed entries
 */
async function analyzeLogFileStream(filePath, onProgress) {
  const stream = createLogStream(filePath);
  const fileSize = fs.statSync(filePath).size;
  let totalLines = 0;
  const results = [];

  for await (const entry of stream) {
    totalLines++;
    results.push(entry);
    // Report progress every 100k lines to balance overhead with responsiveness
    if (onProgress && totalLines % 100000 === 0) {
      onProgress({ fileSize, totalLines, percent: Math.round((totalLines / fileSize) * 100) });
    }
  }

  if (onProgress) {
    onProgress({ fileSize, totalLines, percent: 100 });
  }

  return results;
}

/**
 * Streaming version of getTimelineData for large files
 * @param {AsyncIterator} stream - Log entry stream
 * @returns {Object} Timeline data keyed by hour
 */
async function getTimelineDataStream(stream) {
  const timeline = {};
  
  for await (const entry of stream) {
    if (entry.timestamp) {
      const hour = getHourBucket(entry.timestamp);
      if (!hour) continue;
      if (!timeline[hour]) timeline[hour] = { ERROR: 0, WARN: 0, total: 0 };
      timeline[hour].total++;
      if (entry.level === 'ERROR') timeline[hour].ERROR++;
      if (entry.level === 'WARN') timeline[hour].WARN++;
    }
  }
  
  return timeline;
}

/**
 * Streaming version of getLoggerDistribution
 * @param {AsyncIterator} stream - Log entry stream
 * @returns {Array} Sorted logger distribution
 */
async function getLoggerDistributionStream(stream) {
  const loggers = {};
  
  for await (const entry of stream) {
    if (entry.logger) {
      loggers[entry.logger] = (loggers[entry.logger] || 0) + 1;
    }
  }
  
  return Object.entries(loggers)
    .map(([logger, count]) => ({ logger, count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Combined filter and analysis in single stream pass
 * Optimizes performance by avoiding multiple file iterations
 * @param {AsyncIterator} stream - Log entry stream
 * @param {Object} filters - Filter options (level, logger, dateRange, etc.)
 * @returns {Object} Grouped results with summary stats
 */
async function filterAndAnalyzeStream(stream, filters = {}) {
  const grouped = {};
  let totalErrors = 0;
  let totalWarnings = 0;
  const uniqueErrorMessages = new Set();
  const uniqueWarningMessages = new Set();
  let filterError = null;
  const stats = createEmptyErrorFilterStats();

  // Build compound filter once for efficiency
  const filter = filters ? errorLogService.buildEntryFilter(filters) : null;

  for await (const entry of stream) {
    if (filter && !filter(entry)) continue;

    collectErrorFilterStats(stats, entry);

    if (entry.level === 'ERROR') {
      totalErrors++;
      uniqueErrorMessages.add(normalizeMessage(entry.message));
    } else if (entry.level === 'WARN') {
      totalWarnings++;
      uniqueWarningMessages.add(normalizeMessage(entry.message));
    }

    if (entry.level === 'ERROR' || entry.level === 'WARN') {
      const normalized = normalizeMessage(entry.message);
      const key = `${entry.level}:${normalized}`;

      if (!grouped[key]) {
        grouped[key] = {
          level: entry.level,
          message: normalized,
          count: 0,
          firstOccurrence: entry.timestamp,
          examples: [],
          category: categorizeError(entry.message, entry.logger)
        };
      }

      grouped[key].count++;
      // Limit examples to 3 per group to keep response size manageable
      if (grouped[key].examples.length < 3) {
        grouped[key].examples.push({
          timestamp: entry.timestamp,
          logger: entry.logger,
          thread: entry.thread,
          stackTrace: entry.stackTrace || ''
        });
      }
    }
  }

  return {
    results: Object.values(grouped).sort((a, b) => b.count - a.count),
    summary: {
      totalErrors,
      totalWarnings,
      uniqueErrors: uniqueErrorMessages.size,
      uniqueWarnings: uniqueWarningMessages.size
    },
    filterError,
    ...stats,
    hourlyHeatmap: {
      heatmap: stats.hourlyHeatmap.heatmap,
      days: Array.from(stats.hourlyHeatmap.days).sort()
    }
  };
}

/* === Visualization Data Helpers === */

/**
 * Generates hourly heatmap data for day/hour visualization
 * @param {Array} entries - Log entries
 * @returns {Object} {heatmap: {hour: {date: count}}, days: array of dates}
 */
function getHourlyHeatmap(entries) {
  const heatmap = {};
  const days = new Set();
  
  for (const entry of entries) {
    if (!entry.timestamp) continue;
    /* Same canonical axis as collectErrorFilterStats/timeline: the raw slice
       gave days "05.04.2026" (AEM) and "29/Mar/202" (CLF), and hour NaN for
       anything that is not ISO, so the heatmap could not be joined with any
       other view of the same data. */
    const hour = getHourBucket(entry.timestamp);
    if (!hour) continue;
    const date = hour.slice(0, 10);
    const hourNumber = Number(hour.slice(-2));
    days.add(date);

    if (!heatmap[hourNumber]) heatmap[hourNumber] = {};
    if (!heatmap[hourNumber][date]) heatmap[hourNumber][date] = 0;
    heatmap[hourNumber][date]++;
  }
  
  return { heatmap, days: Array.from(days).sort() };
}

/**
 * Gets distribution of errors/warnings by thread
 * Helps identify problematic thread pools or request handlers
 * @param {Array} entries - Log entries
 * @returns {Array} Sorted array of {thread, count}
 */
function getThreadDistribution(entries) {
  const threads = {};
  
  for (const entry of entries) {
    if (entry.thread) {
      threads[entry.thread] = (threads[entry.thread] || 0) + 1;
    }
  }
  
  return Object.entries(threads)
    .map(([thread, count]) => ({ thread, count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Compares error trends over specified number of days
 * @param {string} filePath - Path to log file
 * @param {number} days - Number of days to analyze (default 7)
 * @returns {Object} {trend: daily counts, totalErrors, totalWarnings}
 */
/**
 * Parses a log timestamp into a Date for the trend comparison.
 * AEM error logs use DD.MM.YYYY; comparing those strings lexicographically
 * against an ISO cutoff dropped every entry, and bucketing by
 * `timestamp.substring(0,10)` produced "05.04.2026" keys (issue #23).
 * @param {string} value
 * @returns {Date|null} null when the format is not recognised
 */
function parseTrendTimestamp(value) {
  if (!value) return null;
  const text = String(value).trim();

  const aem = text.match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/);
  if (aem) {
    const ms = (aem[7] || '000').padEnd(3, '0');
    return new Date(`${aem[3]}-${aem[2]}-${aem[1]}T${aem[4]}:${aem[5]}:${aem[6]}.${ms}Z`);
  }

  const normalized = text.includes('T') && !hasExplicitTimezone(text)
    ? `${text}Z`
    : text;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function getTrendComparison(filePath, days = 7) {
  const stream = createLogStream(filePath);
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const cutoffTime = cutoff.getTime();

  const daily = {};
  let totalErrors = 0;
  let totalWarnings = 0;

  for await (const entry of stream) {
    // Compare parsed Dates: entries whose timestamp cannot be parsed are kept
    // (the previous behaviour), everything else must be inside the window.
    const entryDate = parseTrendTimestamp(entry.timestamp);
    if (entryDate && entryDate.getTime() < cutoffTime) continue;

    const date = entryDate
      ? entryDate.toISOString().slice(0, 10)
      : String(entry.timestamp || '').slice(0, 10);
    if (!date) continue;
    if (!daily[date]) daily[date] = { errors: 0, warnings: 0 };

    if (entry.level === 'ERROR') {
      daily[date].errors++;
      totalErrors++;
    } else if (entry.level === 'WARN') {
      daily[date].warnings++;
      totalWarnings++;
    }
  }

  const trend = Object.entries(daily)
    .map(([date, data]) => ({ date, ...data }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { trend, totalErrors, totalWarnings };
}

/* === Re-exports from Services === */
// Convenience re-exports for unified API surface
const analyzeEntries = groupEntries;
const analyzeAllInOnePass = errorLogService.analyzeAllInOnePass;
const buildEntryFilter = errorLogService.buildEntryFilter;
const countMatchingEntries = errorLogService.countMatchingEntries;
const countMatchingEntriesWithLevels = errorLogService.countMatchingEntriesWithLevels;
const extractPage = errorLogService.extractPage;
const buildRequestFilter = requestLogService.buildRequestFilter;
const countMatchingRequestEntries = requestLogService.countMatchingRequestEntries;
const extractRequestPage = requestLogService.extractRequestPage;
const countAndExtractRequestEntries = requestLogService.countAndExtractRequestEntries;
const buildCDNFilter = cdnLogService.buildCDNFilter;
const countMatchingCDNEntries = cdnLogService.countMatchingCDNEntries;
const extractCDNPage = cdnLogService.extractCDNPage;
const countAndExtractCDNEntries = cdnLogService.countAndExtractCDNEntries;
const analyzeRequestLog = requestLogService.analyzeRequestLog;
const analyzeCDNLog = cdnLogService.analyzeCDNLog;
const analyzeDispatcherLog = dispatcherLogService.analyzeDispatcherLog;
const buildDispatcherFilter = dispatcherLogService.buildDispatcherFilter;
const countAndExtractDispatcherEntries = dispatcherLogService.countAndExtractDispatcherEntries;
const analyzeHttpdErrorLog = httpdErrorLogService.analyzeHttpdErrorLog;
const buildHttpdErrorFilter = httpdErrorLogService.buildHttpdErrorFilter;
const countAndExtractHttpdErrorEntries = httpdErrorLogService.countAndExtractHttpdErrorEntries;

/**
 * AEM Log Analyzer Module
 * Provides filtering, grouping, and analysis for error/request/cdn logs
 * @module analyzer
 */
module.exports = {
  analyzeLogFile,
  getSummary,
  parseAllLevels,
  normalizeMessage,
  filterByDateRange,
  filterByLogger,
  filterByThread,
  filterByRegex,
  filterByPackage,
  exportToCSV,
  exportToJSON,
  generatePDFSummary,
  getTimelineData,
  getLoggerDistribution,
  parseTimestamp,
  analyzeEntries,
  getSummaryFromEntries,
  analyzeLogFileStream,
  getSummaryStream,
  getTimelineDataStream,
  getLoggerDistributionStream,
  filterAndAnalyzeStream,
  getHourlyHeatmap,
  getThreadDistribution,
  getTrendComparison,
  isSafeRegex,
  buildErrorFilterStats,
  analyzeAllInOnePass,
  buildEntryFilter,
  countMatchingEntries,
  countMatchingEntriesWithLevels,
  extractPage,
  buildRequestFilter,
  countMatchingRequestEntries,
  extractRequestPage,
  countAndExtractRequestEntries,
  buildCDNFilter,
  countMatchingCDNEntries,
  extractCDNPage,
  countAndExtractCDNEntries,
  analyzeRequestLog,
  analyzeCDNLog,
  analyzeDispatcherLog,
  analyzeHttpdErrorLog,
  buildDispatcherFilter,
  buildHttpdErrorFilter,
  countAndExtractDispatcherEntries,
  countAndExtractHttpdErrorEntries,
  detectLogType
};

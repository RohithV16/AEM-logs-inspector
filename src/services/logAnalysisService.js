const path = require('path');
const { detectLogSignature, detectLogTypeAndCreateStream } = require('../parser');
const { analyzeAllInOnePass, analyzeAllInOnePassFromStream } = require('./errorLogService');
const { analyzeRequestLog, analyzeRequestLogFromStream } = require('./requestLogService');
const { analyzeCDNLog, analyzeCDNLogFromStream } = require('./cdnLogService');
const { analyzeDispatcherLog, analyzeDispatcherLogFromStream } = require('./dispatcherLogService');
const { analyzeHttpdErrorLog, analyzeHttpdErrorLogFromStream } = require('./httpdErrorLogService');
const { isArchivePath, resolveArchiveTargets } = require('../utils/archive');
const { analyzeMixedFile } = require('./batchAnalysisService');

/* A Cloud Manager bundle is a handful of files; a directory of dumps can be more.
   Bounded so one archive cannot exhaust memory or a request timeout. */
const MAX_BUNDLE_FILES = 100;
const MAX_BUNDLE_RESULTS = 2000;

/**
 * Analyses a single log file (or a ZIP bundle of them).
 * @param {string} filePath
 * @param {function} [onProgress]
 * @returns {Promise<{logType: string, logFamily: string, payload: Object}>}
 */
async function analyzeResolvedLogFile(filePath, onProgress) {
  if (isArchivePath(filePath)) {
    return analyzeArchive(filePath, onProgress);
  }

  const signature = await detectLogSignature(filePath);
  if (!signature.supported) {
    const error = new Error(signature.unsupportedReason);
    error.logSignature = signature;
    throw error;
  }

  /* A file holding several formats is analysed record by record. The payload is
     the batch shape — sources are the formats present — because every consumer
     (dashboard, CLI, export, filters) already renders that for multiple sources. */
  if (signature.logType === 'mixed') {
    const mixed = await analyzeMixedFile(filePath, signature.mixedTypes || [], onProgress);
    const payload = {
      ...mixed,
      success: true,
      logType: 'mixed',
      logFamily: 'mixed',
      supported: true,
      detectedBy: 'content',
      detection: { ...describeDetection(signature), mixedTypes: signature.mixedTypes || [] },
      warning: signature.warning || ''
    };
    return { logType: payload.logType, logFamily: payload.logFamily, payload };
  }

  const { logType, logFamily, stream } = await detectLogTypeAndCreateStream(filePath, {
    logOptions: { levels: 'all' }
  });

  let result;
  if (logType === 'request' || logType === 'access') {
    result = stream
      ? await analyzeRequestLogFromStream(stream, filePath, onProgress)
      : await analyzeRequestLog(filePath, onProgress);
  } else if (logType === 'cdn') {
    result = stream
      ? await analyzeCDNLogFromStream(stream, filePath, onProgress)
      : await analyzeCDNLog(filePath, onProgress);
  } else if (logType === 'dispatcher') {
    result = stream
      ? await analyzeDispatcherLogFromStream(stream, filePath, onProgress)
      : await analyzeDispatcherLog(filePath, onProgress);
  } else if (logType === 'httpderror') {
    result = stream
      ? await analyzeHttpdErrorLogFromStream(stream, filePath, onProgress)
      : await analyzeHttpdErrorLog(filePath, onProgress);
  } else {
    result = stream
      ? await analyzeAllInOnePassFromStream(stream, filePath, onProgress)
      : await analyzeAllInOnePass(filePath, onProgress);
  }

  const payload = buildAnalysisResponse(logType, result, {
    logFamily: logFamily || signature.logFamily,
    supported: true,
    detectedBy: signature.detectedBy,
    signature
  });

  return {
    logType,
    logFamily: logFamily || signature.logFamily,
    payload
  };
}

/* === Archive bundles === */

/**
 * Analyses every log file in a ZIP archive and merges the results.
 * @param {string} archivePath
 * @param {function} [onProgress]
 */
async function analyzeArchive(archivePath, onProgress) {
  const allFiles = resolveArchiveTargets(archivePath);
  const files = allFiles.slice(0, MAX_BUNDLE_FILES);
  const entries = [];

  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    if (onProgress) {
      onProgress({
        filePath: file,
        fileName: path.basename(file),
        completedFiles: index,
        totalFiles: files.length,
        percent: Math.round((index / files.length) * 100)
      });
    }

    try {
      const single = await analyzeResolvedLogFile(file);
      entries.push({
        filePath: file,
        fileName: path.basename(file),
        logType: single.logType,
        logFamily: single.logFamily,
        supported: true,
        rows: countPayloadRows(single.logType, single.payload),
        warning: single.payload.warning || '',
        summary: single.payload.summary || {},
        payload: single.payload
      });
    } catch (error) {
      entries.push({
        filePath: file,
        fileName: path.basename(file),
        logType: 'unknown',
        logFamily: 'unknown',
        supported: false,
        rows: 0,
        warning: error.message,
        summary: {},
        payload: null
      });
    }
  }

  if (onProgress) {
    onProgress({ completedFiles: files.length, totalFiles: files.length, percent: 100 });
  }

  /* Members the extractor could not decompress are reported as failed files so
     the bundle reads "N analysed, M failed" instead of silently losing them. */
  for (const failure of allFiles.failures || []) {
    entries.push({
      filePath: '',
      fileName: failure.name,
      logType: 'unknown',
      logFamily: 'unknown',
      supported: false,
      rows: 0,
      warning: `Could not extract this archive member: ${failure.reason}`,
      summary: {},
      payload: null
    });
  }

  const payload = buildBundleResponse(archivePath, entries, {
    truncated: allFiles.length > files.length,
    totalFilesInArchive: allFiles.length
  });

  return {
    logType: 'bundle',
    logFamily: 'cloud-manager-bundle',
    payload
  };
}

/**
 * Merges per-file payloads into one bundle payload the CLI and dashboard can render.
 * @param {string} archivePath
 * @param {Array<Object>} entries
 * @param {Object} options
 */
function buildBundleResponse(archivePath, entries, options = {}) {
  const byType = {};
  const timeline = {};
  const filterOptions = {};
  const results = [];
  let droppedResults = 0;
  const warnings = [];
  const summary = {
    totalFiles: entries.length,
    analyzedFiles: 0,
    failedFiles: 0,
    totalErrors: 0,
    totalWarnings: 0,
    totalRequests: 0,
    totalEvents: 0,
    totalEntries: 0
  };

  for (const entry of entries) {
    if (!entry.supported) {
      summary.failedFiles++;
      warnings.push(`${entry.fileName}: ${entry.warning}`);
      continue;
    }

    summary.analyzedFiles++;
    const type = entry.logType;
    if (!byType[type]) byType[type] = { files: 0, rows: 0 };
    byType[type].files++;
    byType[type].rows += entry.rows;

    summary.totalErrors += Number(entry.summary.totalErrors || 0);
    summary.totalWarnings += Number(entry.summary.totalWarnings || 0);
    summary.totalRequests += Number(entry.summary.totalRequests || 0);
    summary.totalEvents += Number(entry.summary.totalEvents || 0);
    summary.totalEntries += Number(entry.summary.totalEntries || 0);

    if (entry.warning) warnings.push(`${entry.fileName}: ${entry.warning}`);
    mergeFilterOptions(filterOptions, entry.payload.filterOptions);
    mergeTimeline(timeline, entry.payload.timeline);

    if (Array.isArray(entry.payload.results) && results.length < MAX_BUNDLE_RESULTS) {
      const room = MAX_BUNDLE_RESULTS - results.length;
      for (const row of entry.payload.results.slice(0, room)) {
        results.push({ ...row, sourceFile: entry.fileName });
      }
      // Rows past the cap are dropped, so say so: the summary counts them but a
      // consumer of `results` cannot tell 2000-of-3000 from 2000-of-2000.
      if (entry.payload.results.length > room) {
        droppedResults += entry.payload.results.length - room;
      }
    } else if (Array.isArray(entry.payload.results)) {
      droppedResults += entry.payload.results.length;
    }
  }

  if (options.truncated) {
    warnings.push(`Only the first ${entries.length} of ${options.totalFilesInArchive} files in the archive were analysed.`);
  }

  if (droppedResults > 0) {
    const included = results.length;
    warnings.push(`Only the first ${included} of ${included + droppedResults} rows are included.`);
  }

  const totalRows = Object.values(byType).reduce((sum, bucket) => sum + bucket.rows, 0);
  if (summary.analyzedFiles > 0 && totalRows === 0) {
    warnings.push('Every file in the archive was detected, but no line produced an analysable row.');
  }

  return {
    success: summary.analyzedFiles > 0,
    logType: 'bundle',
    logFamily: 'cloud-manager-bundle',
    supported: true,
    detectedBy: 'archive',
    emptyResult: totalRows === 0,
    resultsTruncated: droppedResults > 0,
    archive: path.basename(archivePath),
    summary: { ...summary, byType },
    files: entries.map(entry => ({
      fileName: entry.fileName,
      filePath: entry.filePath,
      logType: entry.logType,
      logFamily: entry.logFamily,
      supported: entry.supported,
      rows: entry.rows,
      warning: entry.warning,
      summary: entry.summary
    })),
    filterOptions,
    results,
    timeline,
    warnings
  };
}

function mergeTimeline(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const [bucket, values] of Object.entries(source)) {
    if (!values || typeof values !== 'object') continue;
    if (!target[bucket]) target[bucket] = {};
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === 'number') {
        target[bucket][key] = (target[bucket][key] || 0) + value;
      }
    }
  }
  return target;
}

function mergeFilterOptions(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const [key, value] of Object.entries(source)) {
    if (Array.isArray(value)) {
      const merged = new Set([...(target[key] || []), ...value]);
      target[key] = [...merged].sort(compareFilterValues);
    } else if (value && typeof value === 'object') {
      if (!target[key] || typeof target[key] !== 'object') target[key] = {};
      mergeFilterOptions(target[key], value);
    }
  }
  return target;
}

function compareFilterValues(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return String(left).localeCompare(String(right));
}

/* === Payload shaping === */

/**
 * Number of analysable rows a payload represents. Used for the "detected, but
 * nothing parsed" warning and for bundle summaries.
 */
function countPayloadRows(logType, payload = {}) {
  const summary = payload.summary || {};
  if (logType === 'error') {
    return Number(summary.totalErrors || 0) + Number(summary.totalWarnings || 0);
  }
  if (logType === 'request' || logType === 'access' || logType === 'cdn') {
    return Number(summary.totalRequests || 0);
  }
  if (logType === 'dispatcher') return Number(summary.totalEvents || 0);
  if (logType === 'httpderror') return Number(summary.totalEntries || 0);
  /* A mixed-format file is counted per record: the design holds no `results`
     array, so the fall-through returned 0 and a bundle reported the member as
     "detected, no rows" while summary.totalEvents counted its records. */
  if (logType === 'mixed') return Number(summary.totalEvents || 0);
  return Array.isArray(payload.results) ? payload.results.length : 0;
}

/**
 * Adds a machine-readable warning when a file was detected successfully but no
 * line produced a row. This is the difference between "quiet log" and "wrong
 * parser": before, both rendered as an empty dashboard with no explanation.
 */
function applyRowWarning(payload, signature = {}) {
  const rows = countPayloadRows(payload.logType, payload);
  const detectionWarning = signature.warning || '';

  if (rows > 0) {
    if (detectionWarning) payload.warning = detectionWarning;
    return payload;
  }

  payload.emptyResult = true;
  payload.warning = detectionWarning || `Detected a ${payload.logType} log (${signature.detectedBy || 'content'}) but no line produced an analysable row.`;
  payload.sampleLines = signature.sampleLines || [];
  return payload;
}

/**
 * Shapes a service result into the API/CLI payload.
 * @param {string} logType
 * @param {Object} result
 * @param {Object} metadata
 */
function buildAnalysisResponse(logType, result, metadata = {}) {
  const detectedBy = metadata.detectedBy || '';
  const signature = metadata.signature || {};

  if (logType === 'request' || logType === 'access') {
    return applyRowWarning({
      success: true,
      logType,
      logFamily: metadata.logFamily || (logType === 'access' ? 'apache-access' : 'aem-request'),
      supported: true,
      detectedBy,
      detection: describeDetection(signature),
      summary: result.summary,
      filterOptions: result.filterOptions,
      results: result.results,
      methods: result.methods,
      statuses: result.statuses,
      pods: result.pods,
      timeline: result.timeline
    }, signature);
  }

  if (logType === 'cdn') {
    return applyRowWarning({
      success: true,
      logType: 'cdn',
      logFamily: metadata.logFamily || 'cdn-json',
      supported: true,
      detectedBy,
      detection: describeDetection(signature),
      summary: result.summary,
      filterOptions: result.filterOptions,
      methods: result.methods,
      statuses: result.statuses,
      cacheStatuses: result.cacheStatuses,
      countries: result.countries,
      pops: result.pops,
      hosts: result.hosts,
      timeline: result.timeline
    }, signature);
  }

  if (logType === 'dispatcher') {
    return applyRowWarning({
      success: true,
      logType: 'dispatcher',
      logFamily: metadata.logFamily || 'aem-dispatcher',
      supported: true,
      detectedBy,
      detection: describeDetection(signature),
      summary: result.summary,
      filterRules: result.filterRules,
      farms: result.farms,
      renderers: result.renderers,
      cacheStatuses: result.cacheStatuses,
      topUrls: result.topUrls,
      slowestRequests: result.slowestRequests,
      timeline: result.timeline,
      filterOptions: result.filterOptions,
      results: result.results
    }, signature);
  }

  if (logType === 'httpderror') {
    return applyRowWarning({
      success: true,
      logType: 'httpderror',
      logFamily: metadata.logFamily || 'httpd-error',
      supported: true,
      detectedBy,
      detection: describeDetection(signature),
      summary: result.summary,
      levels: result.levels,
      modules: result.modules,
      errorCodes: result.errorCodes,
      clientIps: result.clientIps,
      groupedMessages: result.groupedMessages,
      timeline: result.timeline,
      filterOptions: result.filterOptions,
      results: result.results
    }, signature);
  }

  return applyRowWarning({
    success: true,
    logType: 'error',
    logFamily: metadata.logFamily || 'aem-error',
    supported: true,
    detectedBy,
    detection: describeDetection(signature),
    summary: result.summary,
    results: result.results,
    loggers: result.loggers,
    threads: result.threads,
    pods: result.pods,
    packages: result.packages,
    exceptions: result.exceptions,
    categories: result.categories,
    httpMethods: result.httpMethods,
    packageThreads: result.packageThreads,
    packageExceptions: result.packageExceptions,
    timeline: result.timeline,
    levelCounts: result.levelCounts
  }, signature);
}

function describeDetection(signature = {}) {
  return {
    detectedBy: signature.detectedBy || '',
    matchedLines: Number(signature.matchedLines || 0),
    consideredLines: Number(signature.consideredLines || 0),
    matchRatio: Number(signature.matchRatio || 0),
    sampleLines: signature.sampleLines || [],
    // LOG-TYPES §3 documents `warning` on the detection object; it was only ever
    // surfaced as payload.warning, so API consumers reading `detection` missed
    // "Only 1 of 5 sampled lines matched …".
    warning: signature.warning || ''
  };
}

module.exports = {
  analyzeResolvedLogFile,
  analyzeArchive,
  buildAnalysisResponse,
  buildBundleResponse,
  countPayloadRows
};

/* === AEM Error Log Parsing === */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const zlib = require('zlib');
const { resolveLogTypeFromFileName, getLogFamily } = require('./logTypes');

/**
 * Cloud Manager format: timestamp [pod] *LEVEL* [thread] logger message
 * Example: 05.04.2026 00:00:00.000 [cm-p12345-e67890-aem-author-5795b955bb-6slp7] *INFO* [sling-default-5-...] com.example.Logger msg
 * Groups: 1=timestamp, 2=pod, 3=level, 4=thread, 5=loggerCandidate, 6=messageCandidate
 */
const LOG_PATTERN_CLOUD = /^(\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}(?:\.\d+)?) \[(cm-p[^\]]+)\] \*(\w+)\* \[([^\]]+)\] (?:([a-zA-Z][a-zA-Z0-9_.<>$]*) )?([\s\S]+)$/;

/**
 * Simple logger format: timestamp [thread-id] *LEVEL* [logger-class] message
 * No HTTP context — bracket content is the logger name, rest is message.
 * Example: 29.03.2026 00:00:00.000 [thread-1] *ERROR* [com.example.Component] Something went wrong
 * Groups: 1=timestamp, 2=thread, 3=level, 4=logger, 5=message
 */
const LOG_PATTERN_SIMPLE = /^(\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}(?:\.\d+)?) \[([^\]]+)\] \*(\w+)\* \[([^\]]+)\] (.+)$/;

/**
 * HTTP context format: timestamp [thread-id] *LEVEL* [ip [requestId] METHOD path HTTP/version] logger message
 * Requires full HTTP structure (IP + requestId + METHOD + HTTP/version) to distinguish from
 * simple logger format even when a logger name happens to start with digits/dots.
 * Example: 09.02.2026 23:59:07.330 [qtp-1] *ERROR* [208.127.46.120 [1770681547310] GET /content/site HTTP/1.1] com.example.Logger msg
 * Groups: 1=timestamp, 2=thread, 3=level, 4=threadName(=ip context), 5=loggerCandidate, 6=message
 */
const LOG_PATTERN_HTTP = /^(\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}(?:\.\d+)?) \[([^\]]+)\] \*(\w+)\* \[(\d{1,3}(?:\.\d{1,3}){3} \[\d+\] (?:HEAD|GET|POST|PUT|DELETE|PATCH|OPTIONS) \S+ HTTP\/[\d.]+)\] ([a-zA-Z][a-zA-Z0-9_.<>]*) (.+)$/;
/**
 * ISO-8601 error line: timestamp *LEVEL* logger message
 * The fractional part is optional and the zone is any ISO offset — AEM writes
 * `…T00:00:00.123Z`, but the JDK's ISO_OFFSET_DATE_TIME (and therefore the same
 * line in a configured log pattern) gives `…T00:00:00.123+05:30` or `…T00:00:00Z`.
 */
const ISO_TIMESTAMP_PATTERN = '(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,6})?(?:Z|[+-]\\d{2}:?\\d{2})?)';
const LOG_PATTERN_ISO = new RegExp(`^${ISO_TIMESTAMP_PATTERN}\\s+\\*(\\w+)\\*\\s+([a-zA-Z][a-zA-Z0-9_.<>$]*)?\\s*(.+)$`);

/* === Request, Access, Dispatcher, and HTTPD Patterns === */
/**
 * Outbound request line: timestamp [id] -> METHOD URL HTTP/version [pod]
 * AEM 6.5 writes `->`; AEM as a Cloud Service documents `>` for the same record,
 * so both arrows are accepted. The trailing `[pod]` is a Cloud Manager node id
 * and is optional (classic request.log ends at the HTTP version).
 */
const REQUEST_PATTERN = /^(\d{2}\/\w{3}\/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4}) \[(\d+)\] (?:->|>) (HEAD|GET|POST|PUT|DELETE|PATCH|OPTIONS) (\S+) (HTTP\/[\d.]+)(?: \[([^\]]+)\])?$/;
/**
 * Inbound response line: timestamp [id] <- STATUS content-type response-time-ms [pod]
 * `<` is the Cloud Service spelling; `<-` is AEM 6.5.
 */
const RESPONSE_PATTERN = /^(\d{2}\/\w{3}\/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4}) \[(\d+)\] (?:<-|<) (\d{3}) (.+?) (\d+)ms(?: \[([^\]]+)\])?$/;
/**
 * Access log line — Apache common/combined/CLF, and the Cloud Manager variants
 * which prefix the same record with the pod and write the timestamp without
 * brackets:
 *
 *   Apache combined : 10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 1234 "-" "curl"
 *   aemaccess       : cm-p1-e1-aem-author-x - example@adobe.com 30/Apr/2020:17:37:14 +0000 "GET /a HTTP/1.1" 200 1141 "ref" "ua"
 *   httpdaccess     : cm-p1-e1-aem-publish-x - - 17/Jul/2020:09:14:41 +0000 "GET /a HTTP/1.1" 200 715 "-" "ua"
 *
 * The prefix is always three tokens (client/pod, ident, user); a `cm-p…` first
 * token is a pod, anything else is the client. The timestamp may be bracketed.
 * Group 1 accepts an X-Forwarded-For chain; group 12 keeps the timing unit.
 *
 * The client sits in group 1 for an on-prem record and in group 2 for a
 * `cm-p…` pod record, so both groups have to accept the same quoted chain
 * (`"1.2.3.4, 10.0.0.1"`) — group 2 used to be `\S+`, which dropped every
 * Cloud Manager line whose client slot carried an X-Forwarded-For chain.
 *
 * The request column may be `-`: Apache writes `"-"` for `%r` when the request
 * line never arrived (TLS handshake failures, `408 Request Timeout`, `400 Bad
 * Request`). The record is still a complete CLF line with a status and a byte
 * count, so it must parse (method/url degrade to empty) instead of being
 * dropped — a scan-heavy publish log is mostly those lines and used to be
 * rejected as "Unknown log format".
 *
 * Parsing is done by the linear scanner in `parseAccessFields()` below instead
 * of one large regex: the old pattern had overlapping quantifiers and Sonar
 * S8786 flagged it for potential super-linear backtracking on long lines.
 * `ACCESS_LINE_PATTERN` stays as a `.test()`-compatible wrapper for callers
 * that imported the historical names.
 */
function matchesAccessLine(line) {
  return parseAccessFields(String(line || '').trim()) !== null;
}

const ACCESS_LINE_PATTERN = { test: matchesAccessLine };
// Historical names: both families share the record shape, only the pod prefix differs.
const APACHE_ACCESS_PATTERN = ACCESS_LINE_PATTERN;
const AEM_ACCESS_PATTERN = ACCESS_LINE_PATTERN;
const IS_CLOUD_MANAGER_POD = /^"?cm-p\d/;
/**
 * Dispatcher log line. Two timestamp dialects are in use:
 *   classic AEM  — `[Sun Mar 29 00:00:00 2026] [I] [pid 1 (tid 2)] message`
 *   Cloud Manager / AMS — `[17/Jul/2020:23:48:06 +0000] [I] [cm-p…-publish-…] message`
 * and the second bracket may be absent entirely (AMS samples), so it is optional
 * and classified in parseDispatcherLine as pid/tid or pod (issue #19).
 */
const DISPATCHER_TIMESTAMP_PATTERN = '(?:[A-Za-z]{3}\\s+[A-Za-z]{3}\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}\\s+\\d{4}|\\d{1,2}\\/[A-Za-z]{3}\\/\\d{4}:\\d{2}:\\d{2}:\\d{2}(?:\\s+[+-]\\d{4})?)';
const DISPATCHER_LINE_PATTERN = new RegExp(
  `^\\[(${DISPATCHER_TIMESTAMP_PATTERN})\\]\\s+\\[([A-Za-z]+)\\]\\s+(?:\\[([^\\]]*)\\]\\s+)?(.*)$`
);
const HTTPD_ERROR_PATTERN = new RegExp(
  // Timestamp: Apache 2.4 brackets it, Adobe's Cloud Manager form does not.
  '^\\[?([A-Za-z]{3}\\s+[A-Za-z]{3}\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?\\s+\\d{4})\\]?\\s+'
  + '\\[([a-zA-Z0-9_.-]+):([a-zA-Z0-9]+)\\]\\s+'
  + '\\[pid\\s+(\\d+)(?::tid\\s+(\\d+))?\\]\\s*'
  // Third bracket: `[client ip:port]` (IPv6 keeps its own brackets) on a plain
  // Apache, or the pod name on Cloud Manager.
  + '(?:\\[((?:client\\s+(?:\\[[^\\]]+\\](?::\\d+)?|[^\\]]+))|[^\\[\\]]+)\\]\\s*)?'
  + '(?:(AH\\d{5}):\\s*)?(.*)$'
);
/**
 * Apache 2.2 error line — the same record without the `module:` prefix and
 * without the `[pid N:tid N]` bracket:
 *
 *   [Wed Oct 11 14:32:52 2000] [error] [client 127.0.0.1] client denied by server configuration
 *
 * Apache writes these severity tokens in lower case, always. That is what keeps
 * the shape apart from a dispatcher record (`[I]`, `[E]`, `[WARN]` are upper
 * case), so the bare token is matched case-sensitively here: without it these
 * lines scored as `dispatcher` and produced events whose `pod` was the client
 * address ("client 127.0.0.1").
 */
const HTTPD_ERROR_LEGACY_PATTERN = new RegExp(
  '^\\[?([A-Za-z]{3}\\s+[A-Za-z]{3}\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?\\s+\\d{4})\\]?\\s+'
  + '\\[(emerg|alert|crit|error|warn|notice|info|debug|trace\\d+)\\]\\s*'
  + '(?:\\[((?:client\\s+(?:\\[[^\\]]+\\](?::\\d+)?|[^\\]]+))|[^\\[\\]]+)\\]\\s*)?'
  + '(?:(AH\\d{5}):\\s*)?(.*)$'
);
const ERROR_LOG_REQUEST_CONTEXT_PATTERN = /(?:^|]\s)(HEAD|GET|POST|PUT|DELETE|PATCH|OPTIONS)\s+(\S+)\s+HTTP\/[\d.]+$/;
const STREAM_HIGH_WATER_MARK = 512 * 1024;

/**
 * True when the path names a gzip member. Extensions are matched
 * case-insensitively here because validation (`utils/files.js`) accepts
 * `.GZ`/`.Gz` too: a case-sensitive check downstream read the compressed
 * bytes as UTF-8 and produced a zero-entry analysis with a success exit.
 * @param {string} filePath
 * @returns {boolean}
 */
function isGzipPath(filePath) {
  return String(filePath || '').toLowerCase().endsWith('.gz');
}
const MAX_SIGNATURE_SAMPLE_LINES = 3;
// Content detection samples this many non-empty lines before deciding the type.
// Five lines (the old window) was enough for a canonical Cloud Manager file and
// useless for anything else: one rotated header, or a .gz read as binary, threw it.
const DETECTION_SAMPLE_LINES = 50;
// Below this share of matching lines the signature carries a warning, so a
// dashboard that renders almost nothing can explain itself.
const DETECTION_MIN_MATCH_RATIO = 0.6;
// Share of sampled lines a second format needs before the file is analysed per
// record instead of as one type.
const MIXED_MIN_SHARE = 0.1;

const MONTH_NAMES_MAP = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const DISPATCHER_LEVEL_MAP = {
  D: 'DEBUG',
  I: 'INFO',
  W: 'WARN',
  E: 'ERROR',
  DEBUG: 'DEBUG',
  INFO: 'INFO',
  WARN: 'WARN',
  WARNING: 'WARN',
  ERROR: 'ERROR'
};

function isLikelyLoggerToken(token) {
  const value = String(token || '').trim();
  if (!value) return false;
  if (!/^[a-zA-Z][a-zA-Z0-9_.<>$]*$/.test(value)) return false;
  return value.includes('.') || value.includes('$') || value.includes('<') || value.includes('>') || /[A-Z]/.test(value);
}

/**
 * Parses AEM error log timestamp format: DD.MM.YYYY HH:MM:SS.mmm
 * Note: Java months are 1-indexed, JS Date expects 0-indexed months
 * @param {string} timestampStr - Timestamp in DD.MM.YYYY HH:MM:SS.mmm format
 * @returns {Date} Parsed JavaScript Date object
 */
function parseTimestamp(timestampStr) {
  const [datePart, timePart] = timestampStr.split(' ');
  const [dd, mm, yyyy] = datePart.split('.');
  const [hh, min, ss] = timePart.split(':');
  // Subtract 1 from month because Java uses 1-12, JS uses 0-11
  return new Date(yyyy, mm - 1, dd, hh, min, ss);
}

/**
 * Parses Apache/common log format timestamp with timezone: 29/Mar/2026:00:00:00 +0000
 * @param {string} ts - Timestamp in CLF format
 * @returns {Date|null} Parsed Date or null if invalid
 */
function parseRequestTimestamp(ts) {
  const match = String(ts || '').trim().match(/^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})$/);
  if (!match) return null;
  const [, day, mon, year, hour, min, sec, zone] = match;
  const month = MONTH_NAMES_MAP[mon];
  if (month === undefined) return null;
  // The zone is part of the line, so honour it: building a local Date from the
  // wall-clock text shifted every access/request/dispatcher timestamp by the
  // host's offset (IST on a developer machine, UTC on CI).
  const offsetMinutes = (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5)));
  return new Date(Date.UTC(
    Number.parseInt(year, 10), month, Number.parseInt(day, 10),
    Number.parseInt(hour, 10), Number.parseInt(min, 10), Number.parseInt(sec, 10)
  ) - offsetMinutes * 60 * 1000);
}

function parseDispatcherTimestamp(ts) {
  if (!ts) return null;
  const value = String(ts).trim();
  // Cloud Manager / AMS dispatcher logs use the CLF timestamp, with the zone
  // optional ([29/Nov/2022:01:31:49] appears in AMS samples).
  const clf = value.match(/^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:\s+([+-]\d{4}))?$/);
  if (clf) {
    const [, day, mon, year, hour, min, sec, zone] = clf;
    const month = MONTH_NAMES_MAP[mon];
    if (month === undefined) return null;
    if (zone) {
      return parseRequestTimestamp(`${day}/${mon}/${year}:${hour}:${min}:${sec} ${zone}`);
    }
    // No zone: treat as local, matching the classic dispatcher timestamp.
    return new Date(Number.parseInt(year, 10), month, Number.parseInt(day, 10),
      Number.parseInt(hour, 10), Number.parseInt(min, 10), Number.parseInt(sec, 10));
  }

  const match = value.match(/^([A-Za-z]{3})\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/);
  if (!match) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const [, , mon, day, hour, min, sec, year] = match;
  const month = MONTH_NAMES_MAP[mon];
  if (month === undefined) return null;
  return new Date(Number.parseInt(year, 10), month, Number.parseInt(day, 10), Number.parseInt(hour, 10), Number.parseInt(min, 10), Number.parseInt(sec, 10));
}

function parseHttpdErrorTimestamp(ts) {
  if (!ts) return null;
  const match = String(ts).trim().match(/^([A-Za-z]{3})\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s+(\d{4})$/);
  if (!match) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const [, , mon, day, hour, min, sec, microsec, year] = match;
  const month = MONTH_NAMES_MAP[mon];
  if (month === undefined) return null;
  let millis = 0;
  if (microsec) {
    millis = Math.floor(Number.parseFloat(`0.${microsec}`) * 1000);
  }
  return new Date(Number.parseInt(year, 10), month, Number.parseInt(day, 10), Number.parseInt(hour, 10), Number.parseInt(min, 10), Number.parseInt(sec, 10), millis);
}

/**
 * Parses a single AEM error log line into structured entry
 * @param {string} line - Raw log line
 * @returns {Object|null} Parsed entry or null if line doesn't match pattern
 */
/** Windows/Excel exports prefix a UTF-8 BOM; readline hands it to line 1 only. */
function stripBom(text) {
  const value = String(text || '');
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function parseLine(line) {
  line = stripBom(line);
  // Try HTTP context format first (more specific): [ip [id] METHOD path HTTP/v] logger message
  const httpMatch = line.match(LOG_PATTERN_HTTP);
  if (httpMatch) {
    const [, timestamp, instanceId, level, thread, loggerCandidate, message] = httpMatch;
    const hasLogger = isLikelyLoggerToken(loggerCandidate);
    const logger = hasLogger ? loggerCandidate : '';
    const normalizedMessage = hasLogger ? message : `${loggerCandidate} ${message}`.trim();
    const requestMeta = parseErrorRequestContext(thread);
    return {
      timestamp,
      thread: instanceId,
      instanceId,
      level,
      threadName: thread,
      logger,
      message: normalizedMessage,
      requestContext: thread,
      httpMethod: requestMeta.httpMethod,
      requestPath: requestMeta.requestPath
    };
  }

  // Try Cloud Manager format: [pod] *LEVEL* [thread] logger message
  const cloudMatch = line.match(LOG_PATTERN_CLOUD);
  if (cloudMatch) {
    const [, timestamp, pod, level, thread, logger, message] = cloudMatch;
    return {
      timestamp,
      thread: thread,
      instanceId: pod,
      level,
      threadName: thread,
      logger: logger || '',
      message: message,
      requestContext: pod,
      httpMethod: '',
      requestPath: ''
    };
  }
  
  // Try ISO format: timestamp *LEVEL* logger message
  const isoMatch = line.match(LOG_PATTERN_ISO);
  if (isoMatch) {
    const [, timestamp, level, logger, message] = isoMatch;
    return {
      timestamp,
      thread: 'main',
      instanceId: 'local',
      level,
      threadName: 'main',
      logger: logger || '',
      message,
      requestContext: 'local',
      httpMethod: '',
      requestPath: ''
    };
  }

  const simpleMatch = line.match(LOG_PATTERN_SIMPLE);
  if (!simpleMatch) return null;

  const [, timestamp, instanceId, level, logger, message] = simpleMatch;
  return {
    timestamp,
    thread: instanceId,
    instanceId,
    level,
    threadName: instanceId,
    logger,
    message,
    requestContext: instanceId,
    httpMethod: '',
    requestPath: ''
  };
}

function parseErrorRequestContext(context) {
  if (!context) {
    return { httpMethod: '', requestPath: '' };
  }

  const match = String(context).match(ERROR_LOG_REQUEST_CONTEXT_PATTERN);
  if (!match) {
    return { httpMethod: '', requestPath: '' };
  }

  return {
    httpMethod: match[1].toUpperCase(),
    requestPath: match[2]
  };
}

function getLogTypeFromFileName(filePath) {
  // Alias table lives in logTypes.js so the parser, services, routes and UI all
  // agree on what a Cloud Manager log name means (`httperror`, `aemhttpderror`
  // and `httpdaccess` included).
  return resolveLogTypeFromFileName(filePath);
}

function detectLogTypeFromLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return 'cdn';
  // Apache error before dispatcher, exactly like scoreLogFamilies: an Apache 2.2
  // line (`[Wed Oct 11 14:32:52 2000] [error] [client …] …`) also satisfies the
  // dispatcher shape, and testing dispatcher first routed every rotated
  // `dispatcher_httperror_*.log` to the dispatcher parser — the file-level score
  // said httpderror, then the first-line sniff in
  // detectLogTypeAndCreateStream overrode it, so the analysis reported a
  // dispatcher payload whose pod was the client address.
  if (HTTPD_ERROR_PATTERN.test(trimmed) || HTTPD_ERROR_LEGACY_PATTERN.test(trimmed)) return 'httpderror';
  if (DISPATCHER_LINE_PATTERN.test(trimmed)) return 'dispatcher';
  if (AEM_ACCESS_PATTERN.test(trimmed) || APACHE_ACCESS_PATTERN.test(trimmed)) return 'access';
  if (REQUEST_PATTERN.test(trimmed) || RESPONSE_PATTERN.test(trimmed)) return 'request';
  if (/^\d{2}\/\w{3}\/\d{4}:/.test(trimmed)) return 'request';
  if (LOG_PATTERN_ISO.test(trimmed) || /^\d{2}\.\d{2}\.\d{4}/.test(trimmed)) return 'error';
  return null;
}

function detectLogFamilyFromLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return 'cdn-json';
  // Same order as detectLogTypeFromLine/scoreLogFamilies: Apache 2.2 error
  // lines are also dispatcher-shaped, so they have to be claimed first.
  if (HTTPD_ERROR_PATTERN.test(trimmed) || HTTPD_ERROR_LEGACY_PATTERN.test(trimmed)) return 'httpd-error';
  if (DISPATCHER_LINE_PATTERN.test(trimmed)) return 'aem-dispatcher';
  if (ACCESS_LINE_PATTERN.test(trimmed)) {
    return IS_CLOUD_MANAGER_POD.test(trimmed) ? 'aem-access' : 'apache-access';
  }
  if (REQUEST_PATTERN.test(trimmed) || RESPONSE_PATTERN.test(trimmed)) return 'aem-request';
  if (LOG_PATTERN_SIMPLE.test(trimmed) || LOG_PATTERN_HTTP.test(trimmed) || LOG_PATTERN_CLOUD.test(trimmed) || LOG_PATTERN_ISO.test(trimmed) || /^\d{2}\.\d{2}\.\d{4}/.test(trimmed)) return 'aem-error';
  return null;
}

function buildUnsupportedSignature(filePath, sampleLines = [], detectedBy = 'content', reason = '', meta = {}) {
  return {
    logType: 'unknown',
    logFamily: 'unknown',
    supported: false,
    unsupportedReason: reason || 'Unknown log format. The file does not match any supported parser yet.',
    detectedBy,
    sampleLines: sampleLines.slice(0, MAX_SIGNATURE_SAMPLE_LINES),
    // The evidence has to agree with the reason: "only 1 of 5 sampled lines
    // matched" used to come with matchedLines 0 / consideredLines 3, because the
    // sample was truncated to 3 lines before the counts were built.
    matchedLines: meta.matchedLines || 0,
    consideredLines: meta.consideredLines !== undefined ? meta.consideredLines : sampleLines.length,
    matchRatio: meta.matchRatio || 0,
    warning: '',
    fileName: path.basename(String(filePath || '')) || String(filePath || '')
  };
}

function buildSignatureFromLogType(logType, detectedBy = 'filename', sampleLines = [], meta = {}) {
  let logFamily = meta.logFamily || '';
  if (!logFamily) {
    if (logType === 'request') {
      logFamily = sampleLines.some((line) => APACHE_ACCESS_PATTERN.test(String(line || '').trim()))
        ? 'apache-access'
        : 'aem-request';
    } else if (logType === 'access') {
      logFamily = sampleLines.some((line) => AEM_ACCESS_PATTERN.test(String(line || '').trim()))
        ? 'aem-access'
        : 'apache-access';
    } else {
      logFamily = getLogFamily(logType);
    }
  }

  return {
    logType,
    logFamily,
    supported: true,
    unsupportedReason: '',
    detectedBy,
    sampleLines: sampleLines.slice(0, MAX_SIGNATURE_SAMPLE_LINES),
    matchedLines: Number(meta.matchedLines || 0),
    consideredLines: Number(meta.consideredLines || 0),
    matchRatio: Number(meta.matchRatio || 0),
    warning: meta.warning || '',
    fileName: path.basename(String(meta.fileName || '')) || String(meta.fileName || '')
  };
}

/**
 * Reads up to `maxLines` non-huge lines from a log file, transparently gunzipping.
 * Used by content detection: the old detector looked at the first five lines of a
 * raw stream, which on a .gz file was five lines of binary noise.
 * @param {string} filePath
 * @param {number} maxLines
 * @returns {Promise<string[]>}
 */
function readLogSampleLines(filePath, maxLines = DETECTION_SAMPLE_LINES) {
  return new Promise((resolve) => {
    const isGz = isGzipPath(filePath);
    let source;
    try {
      // NOSONAR -- filePath is validated at the API/CLI boundary; reading the selected local file is the tool's purpose.
      const fileStream = fs.createReadStream(filePath);
      source = isGz ? fileStream.pipe(zlib.createGunzip()) : fileStream;
    } catch (error) {
      resolve([]);
      return;
    }

    const rl = readline.createInterface({ input: source, crlfDelay: Infinity });
    const lines = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      try { rl.close(); } catch (error) { /* already closed */ }
      try { source.destroy(); } catch (error) { /* already destroyed */ }
      resolve(lines);
    };

    rl.on('line', (line) => {
      lines.push(line);
      if (lines.length >= maxLines) finish();
    });
    rl.on('close', finish);
    rl.on('error', finish);
    if (typeof source.on === 'function') source.on('error', finish);
  });
}

/**
 * A line that only continues the previous record (stack frame, exception header,
 * "Caused by:", wrapped message) must not count against a parser when scoring
 * content. AEM writes the exception on the line *after* the record, unindented
 * ("java.io.IOException: …"), and counting those made genuine error logs score
 * 50% and fall under the acceptance floor. A line only counts as a continuation
 * once a record has actually been seen, so prose that happens to contain a class
 * name is still counted as unmatched.
 */
function isContinuationLine(rawLine, options = {}) {
  const line = String(rawLine || '');
  if (!line.trim()) return false;
  if (/^\s/.test(line)) return true;
  const trimmed = line.trim();
  if (/^(at\s|Caused by:|Suppressed:|\.{3} \d+ more)/.test(trimmed)) return true;
  if (options.afterRecord && /^(?:[a-z_$][\w$]*\.)+[A-Z][\w$]*(?::|$)/.test(trimmed)) return true;
  return false;
}

/**
 * Scores each parser against a sample of the file.
 * @param {string[]} lines
 * @returns {{counts: Object, considered: number, aemAccess: number, apacheAccess: number}}
 */
function scoreLogFamilies(lines) {
  const counts = { error: 0, request: 0, access: 0, dispatcher: 0, httpderror: 0, cdn: 0 };
  let considered = 0;
  let aemAccess = 0;
  let apacheAccess = 0;
  let seenRecord = false;

  for (const rawLine of lines) {
    const line = String(rawLine || '').trim();
    if (!line) continue;

    // HTTPD before dispatcher: an Apache 2.2 error line (`[error] [client …]`)
    // also satisfies the generic dispatcher shape, so testing dispatcher first
    // routed whole error logs to the dispatcher parser.
    if (HTTPD_ERROR_PATTERN.test(line) || HTTPD_ERROR_LEGACY_PATTERN.test(line)) { counts.httpderror++; seenRecord = true; considered++; continue; }
    if (DISPATCHER_LINE_PATTERN.test(line)) { counts.dispatcher++; seenRecord = true; considered++; continue; }
    if (ACCESS_LINE_PATTERN.test(line)) {
      counts.access++;
      if (IS_CLOUD_MANAGER_POD.test(line)) aemAccess++; else apacheAccess++;
      seenRecord = true;
      considered++;
      continue;
    }
    if (REQUEST_PATTERN.test(line) || RESPONSE_PATTERN.test(line)) { counts.request++; seenRecord = true; considered++; continue; }
    if (line.startsWith('{') && parseCDNLine(line)) { counts.cdn++; seenRecord = true; considered++; continue; }
    if (
      LOG_PATTERN_CLOUD.test(line) ||
      LOG_PATTERN_SIMPLE.test(line) ||
      LOG_PATTERN_HTTP.test(line) ||
      LOG_PATTERN_ISO.test(line) ||
      /^\d{2}\.\d{2}\.\d{4}/.test(line)
    ) {
      counts.error++;
      seenRecord = true;
      considered++;
      continue;
    }

    if (isContinuationLine(rawLine, { afterRecord: seenRecord })) continue;
    considered++;
  }

  return { counts, considered, aemAccess, apacheAccess };
}

function familyFromScores(logType, scores) {
  if (logType === 'access') {
    return scores.aemAccess > scores.apacheAccess ? 'aem-access' : 'apache-access';
  }
  return getLogFamily(logType);
}

/**
 * Detects the log type of a file.
 *
 * The file name is a hint, not a verdict: Cloud Manager names are canonical
 * (`author_aemerror_…`), but Apache's own defaults (`error.log`, `access.log`)
 * collide with AEM families, and an unrecognised alias (`httperror`) used to be
 * routed to a parser that matched nothing while still reporting `supported:true`.
 * Content is therefore scored over a sample, and a mismatch between the name and
 * the content is resolved in favour of whichever parser actually matches lines.
 *
 * A file whose sampled lines match no parser at all is reported as unsupported
 * with the sample, instead of silently producing an empty analysis.
 *
 * @param {string} filePath
 * @returns {Promise<Object>} signature with logType/logFamily/supported/matchRatio/warning
 */
async function detectLogSignature(filePath) {
  const filenameType = getLogTypeFromFileName(filePath);
  const lines = await readLogSampleLines(filePath);
  const scores = scoreLogFamilies(lines);
  const sampleLines = lines
    .map(line => String(line || '').trim())
    .filter(Boolean)
    .slice(0, MAX_SIGNATURE_SAMPLE_LINES)
    .map(line => line.slice(0, 240));

  const ranked = Object.entries(scores.counts)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const [bestType, bestMatches] = ranked[0];
  const considered = scores.considered;
  const matchRatio = considered > 0 ? Number((bestMatches / considered).toFixed(3)) : 0;
  const baseMeta = { matchedLines: bestMatches, consideredLines: considered, matchRatio, fileName: filePath };

  if (considered === 0) {
    if (filenameType) {
      return buildSignatureFromLogType(filenameType, 'filename', sampleLines, {
        ...baseMeta,
        warning: 'The file has no readable lines, so the type came from the file name alone.'
      });
    }
    return buildUnsupportedSignature(
      filePath,
      sampleLines,
      'empty-file',
      'Unknown log format: the file is empty or unreadable — nothing to detect.'
    );
  }

  /* A file that mixes dialects (error + request, say) is analysed as one type,
     so the minority rows are dropped. That is the documented contract, but it
     used to happen silently: a 3-line file with 1 error and 2 request rows
     reported 1 row with no warning at all. Say which parser lost. */
  const runnerUp = ranked[1];
  const secondType = runnerUp ? runnerUp[0] : null;
  const secondMatches = runnerUp ? runnerUp[1] : 0;

  /* A file that holds two formats (a concatenated log) is analysed per record:
     each parser's stream skips lines it does not own, so running all of them over
     the file loses nothing. 10 % of the sampled lines is the floor — below it a
     stray foreign record is not enough to justify analysing every format. */
  const presentTypes = ranked
    .filter(([, count]) => count > 0 && count / considered >= MIXED_MIN_SHARE)
    .map(([type]) => type);
  const isMixed = presentTypes.length > 1;

  if (isMixed) {
    const detail = presentTypes
      .map(type => `${scores.counts[type]} ${type}`)
      .join(', ');
    return {
      logType: 'mixed',
      logFamily: 'mixed',
      supported: true,
      detectedBy: 'content',
      unsupportedReason: '',
      sampleLines: sampleLines.slice(0, MAX_SIGNATURE_SAMPLE_LINES),
      matchedLines: bestMatches,
      consideredLines: considered,
      matchRatio,
      warning: `This file holds several formats (${detail} of ${considered} sampled lines). Every record is analysed with its own parser.`,
      mixedTypes: presentTypes,
      fileName: path.basename(String(filePath || '')) || String(filePath || '')
    };
  }

  if (bestMatches > 0 && (matchRatio >= DETECTION_MIN_MATCH_RATIO || filenameType === bestType)) {
    const warning = (matchRatio < DETECTION_MIN_MATCH_RATIO
      ? `Only ${bestMatches} of ${considered} sampled lines matched the ${bestType} parser.`
      : '');
    return buildSignatureFromLogType(bestType, 'content', sampleLines, {
      ...baseMeta,
      logFamily: familyFromScores(bestType, scores),
      warning: warning.trim()
    });
  }

  if (filenameType && scores.counts[filenameType] > 0) {
    // A canonical Cloud Manager name outranks weak content, but the mismatch is
    // still reported: the dashboard shows the warning instead of an empty page.
    return buildSignatureFromLogType(filenameType, 'filename', sampleLines, {
      ...baseMeta,
      warning: `The file name suggests "${filenameType}" but only ${scores.counts[filenameType]} of ${considered} sampled lines matched that parser.`
    });
  }

  if (bestMatches > 0) {
    return buildUnsupportedSignature(
      filePath,
      sampleLines,
      'content',
      `Unknown log format: only ${bestMatches} of ${considered} sampled lines matched the ${bestType} parser.`,
      baseMeta
    );
  }

  const nameHint = filenameType ? ` The file name suggests "${filenameType}", but its parser matched 0 lines.` : '';
  return buildUnsupportedSignature(
    filePath,
    sampleLines,
    'content',
    `Unknown log format: no supported parser matched any of the ${considered} sampled line(s).${nameHint}`,
    { ...baseMeta, matchedLines: 0, matchRatio: 0 }
  );
}

/**
 * Filters entries to focus on actionable issues - errors and warnings
 * @param {Object} entry - Log entry with level field
 * @returns {boolean} True if entry is ERROR or WARN
 */
function isErrorOrWarn(entry) {
  if (!entry) return false;
  const level = String(entry.level || '').toUpperCase();
  return level === 'ERROR' || level === 'WARN' || level === 'CRIT' || level === 'EMERG' || level === 'ALERT';
}

/**
 * Synchronously parses AEM error log file, extracting ERROR/WARN entries with stack traces
 * Uses in-memory approach - suitable for files under ~50MB
 * @param {string} filePath - Path to log file
 * @returns {Array} Array of error/warning entries with stack traces
 */
function parseLogFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);
  
  const entries = [];
  let current = null;
  
  for (const line of lines) {
    const parsed = parseLine(line);
    if (parsed) {
      // New log entry starts - flush previous entry with accumulated stack trace
      if (current) entries.push(current);
      current = { ...parsed, stackTrace: '' };
    } else if (current && line.trim()) {
      // Continuation line (stack trace or multi-line message) - append to current entry
      current.stackTrace += (current.stackTrace ? '\n' : '') + line;
    }
  }
  // Don't forget the last entry still in progress
  if (current) entries.push(current);
  
  // Focus analysis on actionable entries only
  return entries.filter(e => isErrorOrWarn(e));
}

/**
 * Parses entire log file including all log levels (INFO, DEBUG, etc.)
 * Used when complete log analysis is needed, not just errors
 * @param {string} filePath - Path to log file
 * @returns {Array} All log entries regardless of level
 */
function parseAllLevels(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/);
  
  const entries = [];
  let current = null;
  
  for (const line of lines) {
    const parsed = parseLine(line);
    if (parsed) {
      if (current) entries.push(current);
      current = { ...parsed, stackTrace: '' };
    } else if (current && line.trim()) {
      current.stackTrace += (current.stackTrace ? '\n' : '') + line;
    }
  }
  if (current) entries.push(current);
  
  return entries;
}

/**
 * Creates async generator for streaming large log files efficiently
 * Uses generator to avoid loading entire file into memory
 * @param {string} filePath - Path to log file
 * @param {Object} options - Options: levels='all' to include INFO/DEBUG
 * @yields {Object} Log entries with stack traces
 */
async function* createLogStream(filePath, options = {}) {
  const isGz = isGzipPath(filePath);
  let stream;

  if (isGz) {
    const gzip = zlib.createGunzip();
    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(gzip);
    stream = gzip;
  } else {
    stream = fs.createReadStream(filePath, {
      encoding: 'utf-8',
      highWaterMark: STREAM_HIGH_WATER_MARK
    });
  }

  const rl = readline.createInterface({ input: stream });
  yield* createLogStreamFromLines(rl, options);
}

async function* createLogStreamFromLines(lines, options = {}) {
  const allLevels = options.levels === 'all';
  let current = null;

  for await (const line of lines) {
    const parsed = parseLine(line);
    if (parsed) {
      // Yield previous entry when new one starts (handles multi-line stack traces)
      if (current && (allLevels || isErrorOrWarn(current))) {
        yield current;
      }
      current = { ...parsed, stackTrace: '' };
    } else if (current && line.trim()) {
      // Accumulate continuation lines as stack trace
      current.stackTrace += (current.stackTrace ? '\n' : '') + line;
    }
  }
  // Yield final accumulated entry
  if (current && (allLevels || isErrorOrWarn(current))) {
    yield current;
  }
}

/**
 * Gets file size in bytes for progress calculations
 * @param {string} filePath - Path to file
 * @returns {number} File size in bytes
 */
function getFileSize(filePath) {
  const stats = fs.statSync(filePath);
  return stats.size;
}

/* === Access Log Parsing === */

/**
 * Parses an access log line (Apache combined format, CLF, or AEM internal RequestLog format)
 * @param {string} line - Raw log line
 * @returns {Object|null} Structured access entry or null
 */
/**
 * Converts an access-log timing token to milliseconds.
 * Apache's `%D` is microseconds, `%T` is seconds, custom formats often append
 * "ms"/"us". Treating every number as milliseconds inflated microsecond timings
 * by 1000x (a 12 ms request showed as 12,000 ms).
 */
function normalizeAccessDuration(value, unit) {
  /* No duration field means "unknown", not "0 ms". Returning 0 put every
     untimed CLF record into the latency sample as a fabricated zero, which
     dragged the average and p50 down and let a file with no timing column
     report "0 ms" as if it had measured one. */
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  if (unit === 'us') return Math.round((numeric / 1000) * 1000) / 1000;
  if (unit === 's') return numeric * 1000;
  return numeric;
}

/**
 * Splits an X-Forwarded-For chain into its hops. The left-most entry is the
 * original client; the rest are proxies.
 */
function splitForwardedFor(value) {
  const cleaned = String(value || '').replace(/^"|"$/g, '').trim();
  if (!cleaned) return [];
  return cleaned.split(',').map(part => part.trim()).filter(Boolean);
}

/**
 * Access log fields are quoted, and Apache escapes a literal quote or backslash
 * inside them as `\"` / `\\`. Matching `[^"]*` stopped at the escaped quote and
 * dropped the whole line; the escape has to be consumed by the pattern and then
 * removed from the value.
 */
function unescapeLogField(value) {
  return String(value || '').replace(/\\(.)/g, '$1');
}

function isLogWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';
}

function skipLogWhitespace(text, start) {
  let pos = start;
  while (pos < text.length && isLogWhitespace(text[pos])) pos++;
  return pos;
}

function isAsciiLetter(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

function isAsciiDigit(ch) {
  return ch >= '0' && ch <= '9';
}

/**
 * Reads one CLF prefix token. The token may be quoted and may carry an
 * X-Forwarded-For chain (`10.0.0.6, 172.16.0.9` or `"10.0.0.6, 172.16.0.9"`),
 * with at most 8 comma-separated hops of up to 64 characters each. Scanning
 * linearly avoids the backtracking that a nested regex quantifier allowed.
 */
function readAccessChainToken(text, start) {
  let pos = start;
  const quoted = text[pos] === '"';
  if (quoted) pos++;

  const atomStart = pos;
  while (pos < text.length && !isLogWhitespace(text[pos]) && text[pos] !== '"') pos++;
  if (pos === atomStart) return null;

  let chains = 0;
  while (chains < 8) {
    // The previous atom ended in a comma and the chain continues after spaces.
    if (text[pos - 1] === ',' && pos < text.length && isLogWhitespace(text[pos])) {
      let next = skipLogWhitespace(text, pos);
      const tokenStart = next;
      while (next < text.length && !isLogWhitespace(text[next]) && text[next] !== '"' && text[next] !== ',') {
        next++;
        if (next - tokenStart > 64) return null;
      }
      if (next === tokenStart) return null;
      pos = next;
      chains++;
      continue;
    }
    // A comma directly after the atom starts the next hop.
    if (pos < text.length && text[pos] === ',') {
      let next = skipLogWhitespace(text, pos + 1);
      const tokenStart = next;
      while (next < text.length && !isLogWhitespace(text[next]) && text[next] !== '"' && text[next] !== ',') {
        next++;
        if (next - tokenStart > 64) return null;
      }
      if (next === tokenStart) return null;
      pos = next;
      chains++;
      continue;
    }
    break;
  }

  if (quoted) {
    if (text[pos] !== '"') return null;
    const value = text.slice(start, pos + 1);
    return { value, end: pos + 1 };
  }

  return { value: text.slice(start, pos), end: pos };
}

/** Reads the optional request timing column: `<number>[ms|us|s]` to end of line. */
function readAccessTimingToken(text, start) {
  let pos = start;
  if (!isAsciiDigit(text[pos])) return null;
  while (pos < text.length && isAsciiDigit(text[pos])) pos++;
  if (text[pos] === '.') {
    pos++;
    if (!isAsciiDigit(text[pos])) return null;
    while (pos < text.length && isAsciiDigit(text[pos])) pos++;
  }
  const number = text.slice(start, pos);
  const remainder = text.slice(pos);
  if (remainder === '') return { number, unit: undefined, end: pos };
  if (remainder === 'ms' || remainder === 'us' || remainder === 's') {
    return { number, unit: remainder, end: text.length };
  }
  return null;
}

/** Reads a quoted field supporting `\"` and `\\` escapes, capped at 2048 units. */
function readEscapedQuotedField(text, start) {
  if (text[start] !== '"') return null;
  let pos = start + 1;
  let units = 0;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '"') {
      return { value: text.slice(start + 1, pos), end: pos + 1 };
    }
    if (ch === '\\') {
      if (pos + 1 >= text.length) return null;
      pos += 2;
    } else {
      pos++;
    }
    units++;
    if (units > 2048) return null;
  }
  return null;
}

function readAccessTimestamp(text, start) {
  let pos = start;
  if (text[pos] === '[') pos++;
  const valueStart = pos;
  if (!isAsciiDigit(text[pos]) || !isAsciiDigit(text[pos + 1])) return null;
  pos += 2;
  if (text[pos] !== '/') return null;
  pos++;
  if (!isAsciiLetter(text[pos]) || !isAsciiLetter(text[pos + 1]) || !isAsciiLetter(text[pos + 2])) return null;
  pos += 3;
  if (text[pos] !== '/') return null;
  pos++;
  for (let i = 0; i < 4; i++) {
    if (!isAsciiDigit(text[pos + i])) return null;
  }
  pos += 4;
  for (let i = 0; i < 3; i++) {
    if (text[pos] !== ':') return null;
    pos++;
    if (!isAsciiDigit(text[pos]) || !isAsciiDigit(text[pos + 1])) return null;
    pos += 2;
  }
  const whitespaceStart = pos;
  pos = skipLogWhitespace(text, pos);
  if (pos === whitespaceStart) return null;
  if (text[pos] !== '+' && text[pos] !== '-') return null;
  pos++;
  for (let i = 0; i < 4; i++) {
    if (!isAsciiDigit(text[pos + i])) return null;
  }
  pos += 4;
  const value = text.slice(valueStart, pos);
  if (text[pos] === ']') pos++;
  return { value, end: pos };
}

function readAccessRequestField(inner) {
  if (inner === '-') {
    return { method: '-', url: '', version: undefined };
  }
  let pos = 0;
  while (pos < inner.length && inner[pos] >= 'A' && inner[pos] <= 'Z') pos++;
  if (pos === 0) return null;
  const method = inner.slice(0, pos);
  pos = skipLogWhitespace(inner, pos);
  const rest = inner.slice(pos);

  let url = rest;
  let version;
  let lastSpace = rest.length - 1;
  while (lastSpace >= 0 && !isLogWhitespace(rest[lastSpace])) lastSpace--;
  if (lastSpace >= 0) {
    const versionToken = rest.slice(lastSpace + 1);
    if (versionToken.startsWith('HTTP/') && versionToken.length > 5) {
      const candidate = versionToken.slice(5);
      let validVersion = true;
      for (let i = 0; i < candidate.length; i++) {
        if (!isAsciiDigit(candidate[i]) && candidate[i] !== '.') {
          validVersion = false;
          break;
        }
      }
      if (validVersion) {
        let runStart = lastSpace;
        while (runStart > 0 && isLogWhitespace(rest[runStart - 1])) runStart--;
        url = rest.slice(0, runStart);
        version = candidate;
      }
    }
  }

  for (let i = 0; i < url.length; i++) {
    if (isLogWhitespace(url[i])) return null;
  }
  return { method, url, version };
}

function parseAccessFields(text) {
  if (!text) return null;
  let pos = 0;

  const first = readAccessChainToken(text, pos);
  if (!first) return null;
  pos = skipLogWhitespace(text, first.end);
  if (pos === first.end) return null;

  const second = readAccessChainToken(text, pos);
  if (!second) return null;
  pos = skipLogWhitespace(text, second.end);
  if (pos === second.end) return null;

  const thirdStart = pos;
  while (pos < text.length && !isLogWhitespace(text[pos])) pos++;
  if (pos === thirdStart) return null;
  const third = text.slice(thirdStart, pos);

  const afterThird = skipLogWhitespace(text, pos);
  if (afterThird === pos) return null;
  pos = afterThird;

  const timestamp = readAccessTimestamp(text, pos);
  if (!timestamp) return null;
  pos = skipLogWhitespace(text, timestamp.end);
  if (pos === timestamp.end) return null;

  if (text[pos] !== '"') return null;
  const requestClose = text.indexOf('"', pos + 1);
  if (requestClose < 0) return null;
  const request = readAccessRequestField(text.slice(pos + 1, requestClose));
  if (!request) return null;
  pos = requestClose + 1;

  const afterRequest = skipLogWhitespace(text, pos);
  if (afterRequest === pos) return null;
  pos = afterRequest;

  const statusStart = pos;
  while (pos < text.length && !isLogWhitespace(text[pos])) pos++;
  const status = text.slice(statusStart, pos);
  if (!(status === '-' || (status.length === 3 && isAsciiDigit(status[0]) && isAsciiDigit(status[1]) && isAsciiDigit(status[2])))) {
    return null;
  }
  const afterStatus = skipLogWhitespace(text, pos);
  if (afterStatus === pos) return null;
  pos = afterStatus;

  const bytesStart = pos;
  while (pos < text.length && !isLogWhitespace(text[pos])) pos++;
  if (pos === bytesStart) return null;
  const bytesToken = text.slice(bytesStart, pos);

  let referrer;
  let userAgent;
  let responseTimeToken;
  let responseUnit;

  if (pos < text.length) {
    const afterBytes = skipLogWhitespace(text, pos);
    if (afterBytes === pos) return null;
    pos = afterBytes;

    if (text[pos] === '"') {
      const referrerField = readEscapedQuotedField(text, pos);
      if (!referrerField) return null;
      referrer = referrerField.value;
      pos = referrerField.end;
      const afterReferrer = skipLogWhitespace(text, pos);
      if (afterReferrer === pos) return null;
      pos = afterReferrer;

      const userAgentField = readEscapedQuotedField(text, pos);
      if (!userAgentField) return null;
      userAgent = userAgentField.value;
      pos = userAgentField.end;

      if (pos < text.length) {
        const afterUserAgent = skipLogWhitespace(text, pos);
        if (afterUserAgent === pos) return null;
        pos = afterUserAgent;
        const timing = readAccessTimingToken(text, pos);
        if (!timing) return null;
        responseTimeToken = timing.number;
        responseUnit = timing.unit;
        pos = timing.end;
      }
    } else {
      const timing = readAccessTimingToken(text, pos);
      if (!timing) return null;
      responseTimeToken = timing.number;
      responseUnit = timing.unit;
      pos = timing.end;
    }
  }

  if (pos !== text.length) return null;

  return [
    text,
    first.value,
    second.value,
    third,
    timestamp.value,
    request.method,
    request.url,
    request.version,
    status,
    bytesToken,
    referrer,
    userAgent,
    responseTimeToken,
    responseUnit
  ];
}

function parseAccessLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;

  const match = parseAccessFields(trimmed);
  if (!match) return null;

  const [
    , firstToken, secondToken, thirdToken, timestamp,
    method, url, httpVersionRaw, status, bytesToken,
    referrer, userAgent, responseTimeToken, responseUnit
  ] = match;

  const parsedTimestamp = parseRequestTimestamp(timestamp);
  const httpVersion = httpVersionRaw
    ? (httpVersionRaw.startsWith('HTTP/') ? httpVersionRaw : `HTTP/${httpVersionRaw}`)
    : '';
  const bytes = bytesToken && bytesToken !== '-' && !Number.isNaN(Number.parseInt(bytesToken, 10))
    ? Number.parseInt(bytesToken, 10)
    : 0;
  const responseTime = normalizeAccessDuration(responseTimeToken, responseUnit);

  // Cloud Manager prefixes the same record with the pod: `cm-p… - - <ts> "GET …"`.
  // A plain Apache/CLF line starts with the client (or an X-Forwarded-For chain).
  const cloudManagerPod = IS_CLOUD_MANAGER_POD.test(firstToken);
  const pod = cloudManagerPod ? firstToken.replace(/^"|"$/g, '') : '';
  const clientToken = cloudManagerPod ? (secondToken === '-' ? '' : secondToken) : firstToken;
  const forwardedFor = clientToken ? splitForwardedFor(clientToken) : [];

  // `"-"` is Apache's %r for a record whose request line never arrived
  // (408/400 on a dropped connection): the record still has a status and a
  // byte count, so keep it with an empty method and URL.
  const requestMethod = method === '-' ? '' : method;
  const requestUrl = method === '-' ? '' : url;

  return {
    type: 'access',
    timestamp: parsedTimestamp ? parsedTimestamp.toISOString().slice(0, 19) : timestamp,
    rawTimestamp: timestamp,
    parsedTimestamp,
    thread: '',
    threadId: '',
    pod,
    clientIp: forwardedFor[0] || '',
    forwardedFor: forwardedFor.length > 1 ? forwardedFor : [],
    user: thirdToken && thirdToken !== '-' ? thirdToken : '',
    method: requestMethod,
    url: requestUrl,
    httpVersion,
    status: status === '-' ? null : Number.parseInt(status, 10),
    bytes,
    responseTime,
    referrer: referrer ? unescapeLogField(referrer) : '',
    userAgent: userAgent ? unescapeLogField(userAgent) : '',
    direction: 'access',
    rawLine: line
  };
}

/**
 * Creates async generator for streaming access logs
 * @param {string} filePath - Path to access log file
 * @yields {Object} Parsed access entries
 */
async function* createAccessLogStream(filePath) {
  const isGz = isGzipPath(filePath);
  let stream;

  if (isGz) {
    const gzip = zlib.createGunzip();
    // NOSONAR -- filePath is validated at the API/CLI boundary; reading the selected local file is the tool's purpose.
    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(gzip);
    stream = gzip;
  } else {
    // NOSONAR -- same validated local log path as the gzip branch above.
    stream = fs.createReadStream(filePath, { encoding: 'utf-8', highWaterMark: STREAM_HIGH_WATER_MARK });
  }

  const rl = readline.createInterface({ input: stream });
  yield* createAccessLogStreamFromLines(rl);
}

async function* createAccessLogStreamFromLines(lines) {
  for await (const line of lines) {
    const parsed = parseAccessLine(line);
    if (parsed) {
      yield parsed;
    }
  }
}

/* === Request Log Parsing === */
// Request logs track HTTP requests going through AEM dispatcher/publish
// Format: bidirectional with -> (outbound) and <- (inbound) markers

/**
 * Parses AEM request log lines (both outbound requests and inbound responses)
 * Distinguishes by direction marker: -> for requests, <- for responses
 * @param {string} line - Raw request log line
 * @returns {Object|null} Parsed request/response or null if not matched
 */
function parseRequestLine(line) {
  line = stripBom(line);
  // Try request line (->) - outbound from AEM
  let match = line.match(REQUEST_PATTERN);
  if (match) {
    return {
      type: 'request',
      timestamp: match[1],
      threadId: match[2],
      method: match[3],
      url: match[4],
      httpVersion: match[5],
      pod: match[6] || '',
      direction: 'outbound'
    };
  }

  // Try response line (<-) - inbound to AEM (includes timing)
  match = line.match(RESPONSE_PATTERN);
  if (match) {
    return {
      type: 'response',
      timestamp: match[1],
      threadId: match[2],
      status: Number.parseInt(match[3]),
      contentType: match[4],
      responseTime: Number.parseInt(match[5]),  // Critical for performance analysis
      pod: match[6] || '',
      direction: 'inbound'
    };
  }

  return parseAccessLine(line);
}

/**
 * Creates async generator for streaming AEM request logs
 * Handles both plain text and gzip-compressed logs (common in production)
 * @param {string} filePath - Path to request log file
 * @yields {Object} Parsed request/response entries
 */
async function* createRequestLogStream(filePath) {
  const isGz = isGzipPath(filePath);
  let stream;
  
  // Gzip detection allows processing archived logs without manual decompression
  if (isGz) {
    const gzip = zlib.createGunzip();
    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(gzip);
    stream = gzip;
  } else {
    stream = fs.createReadStream(filePath, { encoding: 'utf-8', highWaterMark: STREAM_HIGH_WATER_MARK });
  }

  const rl = readline.createInterface({ input: stream });
  yield* createRequestLogStreamFromLines(rl);
}

async function* createRequestLogStreamFromLines(lines) {
  const pendingRequests = new Map();

  for await (const line of lines) {
    const parsed = parseRequestLine(line);
    if (!parsed) continue;

    if (parsed.type === 'access') {
      // Apache access logs are already complete
      yield parsed;
      continue;
    }

    if (parsed.direction === 'outbound') {
      // It's a request start
      pendingRequests.set(parsed.threadId, parsed);
    } else if (parsed.direction === 'inbound') {
      // It's a response end
      const request = pendingRequests.get(parsed.threadId);
      if (request) {
        // Merge request and response
        const completeEntry = {
          ...request,
          ...parsed,
          // The classic request.log has no pod at all; keep whichever half has one.
          pod: request.pod || parsed.pod || '',
          type: 'combined_request'
        };
        pendingRequests.delete(parsed.threadId);
        yield completeEntry;
      } else {
        // Orphaned response (could happen if log starts mid-rotation)
        yield parsed;
      }
    }
  }

  // Yield any remaining requests that didn't get a response
  for (const request of pendingRequests.values()) {
    yield request;
  }
}

/* === CDN Log Parsing (JSON Lines) === */
// CDN logs are in JSON Lines format - each line is a complete JSON object
// Contains request-level details: timing, cache status, geographic data

/**
 * Parses CDN log entry from JSON Lines format
 * Maps CDN provider field names to normalized internal names
 * @param {string} line - Raw JSON line from CDN log
 * @returns {Object|null} Normalized CDN entry or null if invalid
 */
function parseCDNLine(line) {
  try {
    const obj = JSON.parse(line.trim());
    /* CloudFront-shaped exports quote their numbers ("ttfb":"12"). Passing the
       strings through made the service concatenate them — `totalTtfb += ttfb`
       with 0 + "12" + "100" is the string "012100", so two requests averaged
       6050 ms instead of 56. Coerce at the boundary. */
    const toFiniteNumber = (value) => {
      if (value === null || value === undefined || value === '') return null;
      const numeric = Number(value);
      return Number.isFinite(numeric) ? numeric : null;
    };
    // Require timestamp and status - these are essential for analysis
    if (obj.timestamp && obj.status) {
      return {
        timestamp: obj.timestamp,
        ttfb: toFiniteNumber(obj.ttfb),      // Time To First Byte - server processing time
        ttlb: toFiniteNumber(obj.ttlb),      // Time To Last Byte - total response time
        clientIp: obj.cli_ip,
        clientCountry: obj.cli_country,
        clientRegion: obj.cli_region,
        requestId: obj.rid,  // Correlates with AEM request logs
        userAgent: obj.req_ua,
        aemEnvKind: obj.aem_envKind,
        aemTenant: obj.aem_tenant,
        host: obj.host,
        url: obj.url,
        method: obj.method,
        contentType: obj.res_ctype,
        cache: obj.cache,    // HIT/MISS/MODIFIED - cache efficiency indicator
        debug: obj.debug,
        resAge: toFiniteNumber(obj.res_age), // Cache age in seconds
        status: toFiniteNumber(obj.status),
        pop: obj.pop,        // Point of Presence - geographic location
        rules: obj.rules,   // CDN rules fired for this request
        alerts: obj.alerts,
        sample: obj.sample,
        ddos: obj.ddos
      };
    }
  } catch (e) {
    // Non-JSON lines are ignored - might be empty lines or malformed data
  }
  return null;
}

/**
 * Creates async generator for streaming CDN JSON logs
 * Supports gzip compression common with CDN log exports
 * @param {string} filePath - Path to CDN log file
 * @yields {Object} Parsed CDN entries
 */
async function* createCDNLogStream(filePath) {
  const isGz = isGzipPath(filePath);
  let stream;
  
  if (isGz) {
    const gzip = zlib.createGunzip();
    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(gzip);
    stream = gzip;
  } else {
    stream = fs.createReadStream(filePath, { encoding: 'utf-8', highWaterMark: STREAM_HIGH_WATER_MARK });
  }

  const rl = readline.createInterface({ input: stream });
  yield* createCDNLogStreamFromLines(rl);
}

async function* createCDNLogStreamFromLines(lines) {
  for await (const line of lines) {
    const parsed = parseCDNLine(line);
    if (parsed) {
      yield parsed;
    }
  }
}

/* === Dispatcher Log Parsing === */

/* Parses the quoted request prefix of a dispatcher message without a regex:
   `"METHOD url HTTP/x.y"` or `"METHOD url"`. The old pattern combined an
   optional HTTP-version group with a trailing wildcard and was flagged by
   Sonar S8786 for potential super-linear backtracking. */
function parseDispatcherRequestLine(message) {
  if (!message || message[0] !== '"') return null;
  const quoteEnd = message.indexOf('"', 1);
  if (quoteEnd <= 1) return null;
  const inner = message.slice(1, quoteEnd);

  let pos = 0;
  while (pos < inner.length && inner[pos] >= 'A' && inner[pos] <= 'Z') pos++;
  if (pos === 0) return null;
  const method = inner.slice(0, pos);

  const urlStart = skipLogWhitespace(inner, pos);
  if (urlStart === pos) return null;
  pos = urlStart;
  const tokenStart = pos;
  while (pos < inner.length && !isLogWhitespace(inner[pos])) pos++;
  if (pos === tokenStart) return null;
  const url = inner.slice(tokenStart, pos);

  let httpVersion = '';
  if (pos < inner.length) {
    const versionStart = skipLogWhitespace(inner, pos);
    if (versionStart === pos || versionStart >= inner.length) return null;
    const versionToken = inner.slice(versionStart);
    if (!versionToken.startsWith('HTTP/') || versionToken.length <= 5) return null;
    const candidate = versionToken.slice(5);
    for (let i = 0; i < candidate.length; i++) {
      if (!isAsciiDigit(candidate[i]) && candidate[i] !== '.') return null;
    }
    httpVersion = versionToken;
  }

  const rest = message.slice(quoteEnd + 1).replace(/^\s+/, '');
  return { method, url, httpVersion, rest };
}

/**
 * Parses a single Dispatcher log line
 * Format: [Day Mon DD HH:MM:SS YYYY] [LEVEL] [pid %d (tid %d)] <message>
 * @param {string} line - Raw log line
 * @returns {Object|null} Structured dispatcher entry or null
 */
function parseDispatcherLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;

  /* An Apache 2.2 error record (`[Wed Oct 11 14:32:52 2000] [error] [client …]`)
     satisfies the dispatcher shape too: `[A-Za-z]+` accepts the bare lowercase
     severity token and the third bracket is free text. Detection scores it as
     httpderror (case-sensitive level, first match wins), so a per-record analysis
     that ran both streams counted it twice — a two-record file reported three
     events and two errors. Refuse the httpderror shape here so the parser and the
     detector agree on who owns the line. */
  if (HTTPD_ERROR_LEGACY_PATTERN.test(trimmed)) return null;

  const match = trimmed.match(DISPATCHER_LINE_PATTERN);
  if (!match) return null;

  const [, timestamp, rawLevel, bracketToken, message] = match;
  const level = DISPATCHER_LEVEL_MAP[rawLevel.toUpperCase()] || rawLevel.toUpperCase();

  // The bracket after the level is either "pid 1 (tid 2)" (classic AEM) or a pod
  // name (Cloud Manager / AMS). Both forms appear in real dispatcher logs.
  let pid = null;
  let tid = null;
  let pod = '';
  if (bracketToken) {
    const pidMatch = bracketToken.match(/^pid\s+(\d+)(?:\s+\(tid\s+(\d+)\))?$/);
    if (pidMatch) {
      pid = Number.parseInt(pidMatch[1], 10);
      tid = pidMatch[2] ? Number.parseInt(pidMatch[2], 10) : null;
    } else {
      pod = bracketToken.trim();
    }
  }
  const parsedTimestamp = parseDispatcherTimestamp(timestamp);

  let action = null;
  let filterPath = null;
  let filterAction = null;
  let method = null;
  let url = null;
  let cache = null;
  let cacheStatus = null;
  let contentType = null;
  let httpVersion = null;
  let responseTime = null;
  let farm = null;
  let renderer = null;
  let status = null;
  let requestAction = null;

  // 1. Filter evaluation: Filter <path>: (ALLOW|BLOCK)
  const filterMatch = message.match(/Filter\s+(\S+):\s*(ALLOW|BLOCK)/i);
  if (filterMatch) {
    filterPath = filterMatch[1];
    filterAction = filterMatch[2].toUpperCase();
    action = filterAction;
  }

  // 2. Request line. Two dialects:
  //    classic: "METHOD url HTTP/x.y" <cache> <content-type> <time>ms [farm/renderer]
  //    CM/AMS : "METHOD url" - 475ms [farm/0] [action miss] "host"   (status and
  //             HTTP version can be absent, durations can be negative)
  const reqMatch = parseDispatcherRequestLine(message);
  if (reqMatch) {
    method = reqMatch.method;
    url = reqMatch.url;
    httpVersion = reqMatch.httpVersion;
    const rest = reqMatch.rest;

    const actionMatch = rest.match(/\[action\s*([a-z]+)\]/i);
    if (actionMatch) requestAction = actionMatch[1].toLowerCase();

    const farmMatch = rest.match(/\[(?!action)([^\/\]\s]+)(?:\/([^\]]*))?\]/i);
    if (farmMatch) {
      farm = farmMatch[1];
      renderer = farmMatch[2] !== undefined ? farmMatch[2] : null;
    }

    const durationMatch = rest.match(/(-?\d+(?:\.\d+)?)ms\b/);
    if (durationMatch) responseTime = Number(durationMatch[1]);

    // Tokens outside brackets/timings/quotes: status, cache status, content type.
    const cleaned = rest
      .replace(/"[^"]*"/g, ' ')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/-?\d+(?:\.\d+)?ms\b/g, ' ');
    const cacheTokens = new Set(['HIT', 'MISS', 'PASS', 'REVALIDATED', 'REVALIDATE', 'EXPIRED', 'STALE', 'BYPASS']);
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token === '-') {
        // Classic dispatcher writes "-" where the cache status would be; CM/AMS
        // writes it where the HTTP status would be. The difference is whether a
        // content type follows.
        if (index < tokens.length - 1 && !cacheStatus) cacheStatus = '-';
        continue;
      }
      if (status === null && /^\d{3}$/.test(token)) {
        status = Number(token);
        continue;
      }
      if (!cacheStatus && cacheTokens.has(token.toUpperCase())) {
        cacheStatus = token.toUpperCase();
        continue;
      }
      if (!contentType) contentType = token;
    }
    cache = cacheStatus;
  }

  // 3. Cache operations: touching statfile <path>, purging <path>, cache file <path> not found
  const touchMatch = message.match(/touching statfile\s+(\S+)/i);
  if (touchMatch) {
    action = 'touch';
    cache = 'touch';
    url = touchMatch[1];
  }

  const purgeMatch = message.match(/purging\s+(\S+)/i);
  if (purgeMatch) {
    action = 'purge';
    cache = 'purge';
    url = purgeMatch[1];
  }

  const notFoundMatch = message.match(/cache file\s+(\S+)\s+not found/i);
  if (notFoundMatch) {
    action = 'not found';
    cache = 'not found';
    url = notFoundMatch[1];
  }

  return {
    timestamp,
    parsedTimestamp,
    level,
    pid,
    tid,
    pod,
    message,
    type: 'dispatcher',
    action,
    filterPath,
    filterAction,
    requestAction,
    method,
    url,
    status,
    cache,
    cacheStatus,
    contentType,
    httpVersion,
    responseTime,
    farm,
    renderer,
    rawLine: line
  };
}

/**
 * Creates async generator for streaming dispatcher logs
 * @param {string} filePath - Path to dispatcher log file
 * @yields {Object} Parsed dispatcher entries
 */
async function* createDispatcherLogStream(filePath) {
  const isGz = isGzipPath(filePath);
  let stream;

  if (isGz) {
    const gzip = zlib.createGunzip();
    // NOSONAR -- filePath is validated at the API/CLI boundary; reading the selected local file is the tool's purpose.
    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(gzip);
    stream = gzip;
  } else {
    // NOSONAR -- same validated local log path as the gzip branch above.
    stream = fs.createReadStream(filePath, { encoding: 'utf-8', highWaterMark: STREAM_HIGH_WATER_MARK });
  }

  const rl = readline.createInterface({ input: stream });
  yield* createDispatcherLogStreamFromLines(rl);
}

async function* createDispatcherLogStreamFromLines(lines) {
  for await (const line of lines) {
    const parsed = parseDispatcherLine(line);
    if (parsed) {
      yield parsed;
    }
  }
}

/* === Apache HTTPD Error Log Parsing === */

/**
 * Splits the third bracket of an Apache error record into client and pod.
 * Cloud Manager writes the pod where Apache writes `client ip:port`, so a token
 * that does not start with `client ` is the pod and never a client address.
 * @param {string} clientToken
 * @returns {{clientIp: string|null, clientPort: number|null, pod: string}}
 */
function parseHttpdClientToken(clientToken) {
  let clientIp = null;
  let clientPort = null;
  let pod = '';
  if (!clientToken) return { clientIp, clientPort, pod };

  const trimmedClient = clientToken.trim();
  const clientMatch = trimmedClient.match(/^client\s+(.*)$/i);
  if (!clientMatch) {
    // Cloud Manager writes the pod where Apache writes the client.
    return { clientIp, clientPort, pod: trimmedClient };
  }

  const clientValue = clientMatch[1].trim();
  if (clientValue.startsWith('[')) {
    const bracketEnd = clientValue.indexOf(']');
    if (bracketEnd > 0) {
      clientIp = clientValue.slice(1, bracketEnd);
      const rest = clientValue.slice(bracketEnd + 1);
      if (rest.startsWith(':')) {
        clientPort = Number.parseInt(rest.slice(1), 10) || null;
      }
    } else {
      clientIp = clientValue;
    }
  } else if (clientValue.includes(':')) {
    const parts = clientValue.split(':');
    if (parts.length > 2) {
      clientIp = clientValue;
    } else {
      clientIp = parts[0];
      clientPort = Number.parseInt(parts[1], 10) || null;
    }
  } else {
    clientIp = clientValue;
  }
  return { clientIp, clientPort, pod };
}

/**
 * Parses a single Apache HTTPD error log line
 * Format: [Day Mon DD HH:MM:SS[.microsec] YYYY] [module:level] [pid %d:tid %d] [client %s:%d] (?:(AH\d{5}): )?(.*)
 * Apache 2.2 omits `module:` and the pid bracket — see HTTPD_ERROR_LEGACY_PATTERN.
 * @param {string} line - Raw log line
 * @returns {Object|null} Structured HTTPD error entry or null
 */
function parseHttpdErrorLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;

  const match = trimmed.match(HTTPD_ERROR_PATTERN);
  let timestamp;
  let module = null;
  let level;
  let pidStr = null;
  let tidStr = null;
  let clientToken;
  let errorCode;
  let message;

  if (match) {
    [, timestamp, module, level, pidStr, tidStr, clientToken, errorCode, message] = match;
  } else {
    const legacy = trimmed.match(HTTPD_ERROR_LEGACY_PATTERN);
    if (!legacy) return null;
    [, timestamp, level, clientToken, errorCode, message] = legacy;
  }

  const parsedTimestamp = parseHttpdErrorTimestamp(timestamp);
  const pid = pidStr ? Number.parseInt(pidStr, 10) : null;
  const tid = tidStr ? Number.parseInt(tidStr, 10) : null;
  const { clientIp, clientPort, pod } = parseHttpdClientToken(clientToken);

  return {
    timestamp,
    parsedTimestamp,
    module,
    level,
    pid,
    tid,
    pod,
    clientIp,
    clientPort,
    errorCode: errorCode || null,
    message: message || '',
    type: 'httpderror',
    rawLine: line
  };
}

/**
 * Creates async generator for streaming Apache HTTPD error logs
 * @param {string} filePath - Path to HTTPD error log file
 * @yields {Object} Parsed HTTPD error entries
 */
async function* createHttpdErrorLogStream(filePath) {
  const isGz = isGzipPath(filePath);
  let stream;

  if (isGz) {
    const gzip = zlib.createGunzip();
    // NOSONAR -- filePath is validated at the API/CLI boundary; reading the selected local file is the tool's purpose.
    const fileStream = fs.createReadStream(filePath);
    fileStream.pipe(gzip);
    stream = gzip;
  } else {
    // NOSONAR -- same validated local log path as the gzip branch above.
    stream = fs.createReadStream(filePath, { encoding: 'utf-8', highWaterMark: STREAM_HIGH_WATER_MARK });
  }

  const rl = readline.createInterface({ input: stream });
  yield* createHttpdErrorLogStreamFromLines(rl);
}

async function* createHttpdErrorLogStreamFromLines(lines) {
  for await (const line of lines) {
    const parsed = parseHttpdErrorLine(line);
    if (parsed) {
      yield parsed;
    }
  }
}

/* === Log Type Detection === */
// Auto-detection allows user to point at any log file without specifying type
// Falls back to content inspection when filename is ambiguous

/**
 * Detects log file type from filename patterns or content inspection
 * Used to route parsing to correct handler without user specification
 * @param {string} filePath - Path to log file
 * @returns {Promise<string>} 'error', 'request', 'access', 'dispatcher', 'httpderror', or 'cdn'
 */
function detectLogType(filePath) {
  return detectLogSignature(filePath).then(signature => signature.logType);
}

async function detectLogTypeAndCreateStream(filePath, options = {}) {
  const signature = await detectLogSignature(filePath);
  const parserOptions = options.logOptions || {};

  if (!signature.supported) {
    const error = new Error(signature.unsupportedReason);
    error.logSignature = signature;
    throw error;
  }

  if (signature.detectedBy === 'filename') {
    const isGz = isGzipPath(filePath);
    if (!isGz) {
      return { logType: signature.logType, logFamily: signature.logFamily, stream: null };
    }

    if (signature.logType === 'request') {
      return { logType: signature.logType, logFamily: signature.logFamily, stream: createRequestLogStream(filePath) };
    }
    if (signature.logType === 'access') {
      return { logType: signature.logType, logFamily: signature.logFamily, stream: createAccessLogStream(filePath) };
    }
    if (signature.logType === 'dispatcher') {
      return { logType: signature.logType, logFamily: signature.logFamily, stream: createDispatcherLogStream(filePath) };
    }
    if (signature.logType === 'httpderror') {
      return { logType: signature.logType, logFamily: signature.logFamily, stream: createHttpdErrorLogStream(filePath) };
    }
    if (signature.logType === 'cdn') {
      return { logType: signature.logType, logFamily: signature.logFamily, stream: createCDNLogStream(filePath) };
    }
    return { logType: signature.logType, logFamily: signature.logFamily, stream: createLogStream(filePath, parserOptions) };
  }

  const isGz = isGzipPath(filePath);
  // NOSONAR -- filePath is validated at the API/CLI boundary; reading the selected local file is the tool's purpose.
  const rawStream = fs.createReadStream(filePath, {
    highWaterMark: STREAM_HIGH_WATER_MARK
  });
  // Content sniffing has to read through gzip: a .gz read as text is binary noise,
  // which used to make detection fall off a cliff for every compressed archive.
  const readStream = isGz ? rawStream.pipe(zlib.createGunzip()) : rawStream;
  if (!isGz) rawStream.setEncoding('utf-8');
  const rl = readline.createInterface({ input: readStream });
  const iterator = rl[Symbol.asyncIterator]();
  const bufferedLines = [];
  let linesRead = 0;
  let logType = signature.logType;
  let logFamily = signature.logFamily;

  while (linesRead < 5) {
    const { value, done } = await iterator.next();
    if (done) break;
    bufferedLines.push(value);
    if (String(value || '').trim()) {
      linesRead++;
      const detectedType = detectLogTypeFromLine(value);
      if (detectedType) {
        logType = detectedType;
        logFamily = detectLogFamilyFromLine(value) || logFamily;
        break;
      }
    }
  }

  async function* replayLines() {
    for (const line of bufferedLines) {
      yield line;
    }

    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      yield value;
    }
  }

  if (logType === 'request') {
    return { logType, logFamily, stream: createRequestLogStreamFromLines(replayLines()) };
  }
  if (logType === 'access') {
    return { logType, logFamily, stream: createAccessLogStreamFromLines(replayLines()) };
  }
  if (logType === 'dispatcher') {
    return { logType, logFamily, stream: createDispatcherLogStreamFromLines(replayLines()) };
  }
  if (logType === 'httpderror') {
    return { logType, logFamily, stream: createHttpdErrorLogStreamFromLines(replayLines()) };
  }
  if (logType === 'cdn') {
    return { logType, logFamily, stream: createCDNLogStreamFromLines(replayLines()) };
  }

  return { logType: 'error', logFamily, stream: createLogStreamFromLines(replayLines(), parserOptions) };
}

/**
 * AEM Log Parser Module
 * Provides parsing for error logs, request logs, access logs, dispatcher logs, httpd error logs, and CDN JSON logs
 * @module parser
 */
module.exports = { 
  parseLine, 
  parseLogFile, 
  parseAllLevels, 
  parseTimestamp, 
  createLogStream, 
  getFileSize, 
  isErrorOrWarn,
  parseErrorRequestContext,
  parseRequestLine,
  createRequestLogStreamFromLines,
  createRequestLogStream,
  parseCDNLine,
  createCDNLogStreamFromLines,
  createCDNLogStream,
  createLogStreamFromLines,
  detectLogType,
  detectLogSignature,
  detectLogTypeAndCreateStream,
  detectLogTypeFromLine,
  detectLogFamilyFromLine,
  readLogSampleLines,
  scoreLogFamilies,
  getLogTypeFromFileName,
  parseDispatcherLine,
  parseDispatcherTimestamp,
  createDispatcherLogStream,
  createDispatcherLogStreamFromLines,
  parseHttpdErrorLine,
  parseHttpdErrorTimestamp,
  createHttpdErrorLogStream,
  createHttpdErrorLogStreamFromLines,
  parseAccessLine,
  createAccessLogStream,
  createAccessLogStreamFromLines,
  DISPATCHER_LINE_PATTERN,
  HTTPD_ERROR_PATTERN,
  AEM_ACCESS_PATTERN,
  APACHE_ACCESS_PATTERN
};

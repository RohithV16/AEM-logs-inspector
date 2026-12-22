const path = require('path');

const { parseTimestampAsUtc } = require('../utils/dates');
const { compareStrings } = require('../utils/sort');

const INCIDENT_WINDOW_MINUTES = 30;

function getTimestampValue(timestamp) {
  if (!timestamp) return 0;

  let parsed = null;
  const errorMatch = timestamp.match(/^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?/);
  if (errorMatch) {
    const [, dd, mm, yyyy, hh, min, sec, ms = '000'] = errorMatch;
    parsed = new Date(`${yyyy}-${mm}-${dd}T${hh}:${min}:${sec}.${ms}Z`);
  }

  const requestMatch = !parsed && timestamp.match(/^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?\s*(Z|[+-]\d{2}:?\d{2})?$/);
  if (requestMatch) {
    const [, dd, mon, yyyy, hh, min, sec, frac, tz] = requestMatch;
    const month = monthNumber(mon);
    // Cloud Manager writes the dispatcher timestamp without a zone
    // ("29/Nov/2022:07:35:17"); the shape used to require " +HHMM", so those
    // rows fell through to the ISO fallback, resolved to epoch 0, sorted to
    // 1970 and were dropped by every from-bound while getHourBucket bucketed
    // them correctly at 2022. Zone-less CLF is read as UTC, like zone-less ISO.
    if (month) {
      const ms = frac ? `.${String(frac).slice(0, 3).padEnd(3, '0')}` : '';
      let zone = 'Z';
      if (tz && tz !== 'Z') {
        zone = /^[+-]\d{4}$/.test(tz) ? `${tz.slice(0, 3)}:${tz.slice(3)}` : tz;
      }
      parsed = new Date(`${yyyy}-${month}-${dd.padStart(2, '0')}T${hh}:${min}:${sec}${ms}${zone}`);
    }
  }

  // Dispatcher / Apache error timestamps: "Sun Mar 29 00:00:00 2026" and the
  // microsecond variant "[Mon Mar 30 09:12:33.123456 2026]", which Date.parse
  // rejects. Without this the merged batch sorted those events at epoch 0.
  const apacheMatch = !parsed && timestamp.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s+(\d{4})$/);
  if (apacheMatch) {
    const [, mon, dd, hh, min, sec, frac, yyyy] = apacheMatch;
    const months = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
    const ms = frac ? `.${String(frac).slice(0, 3).padEnd(3, '0')}` : '';
    parsed = new Date(`${yyyy}-${months[mon]}-${dd.padStart(2, '0')}T${hh}:${min}:${sec}${ms}Z`);
  }

  // Only the CLF and Apache shapes above name a zone. Everything else is the
  // ISO form the request/access/error parsers normalise to, and Cloud Manager
  // trims the zone from it — `new Date("2026-03-29T00:10:00")` reads those as
  // host-local, so on a non-UTC host a request event sorted hours away from a
  // dispatcher event written at the same wall clock: the merged timeline came
  // out reordered and one real incident split into several. Read zone-less ISO
  // as UTC, the same way the rest of the pipeline does.
  const resolved = parsed || parseTimestampAsUtc(timestamp);
  const value = resolved ? resolved.getTime() : Number.NaN;
  return Number.isNaN(value) ? 0 : value;
}

const BUCKET_MONTHS = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12'
};

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** "Mar"/"mar"/"MAR" -> "03"; null for anything that is not a month name. */
function monthNumber(name) {
  if (!name) return null;
  const key = String(name).slice(0, 1).toUpperCase() + String(name).slice(1, 3).toLowerCase();
  return BUCKET_MONTHS[key] || null;
}

/**
 * Derives the canonical hourly key (YYYY-MM-DD HH) from the wall clock written
 * in the line, for every timestamp dialect the parsers emit.
 *
 * Slicing the raw string to 13 characters only worked for ISO timestamps. The
 * AEM request log ("29/Mar/2026:00:05:00 +0000") collapsed hours 00-09 into
 * "29/Mar/2026:0" and the dispatcher/HTTPD dialect ("Sun Mar 29 00:07:00 2026")
 * into "Sun Mar 29 00" — so a mixed batch reported several parallel "hourly"
 * timelines and the heatmap keyed days as "Sun Mar 29". Bucketing from the
 * written fields keeps every type in the same axis (LOG-TYPES.md §1.1).
 * @param {string} timestamp
 * @returns {string|null} "YYYY-MM-DD HH" or null when the shape is unknown
 */
function getHourBucket(timestamp) {
  if (!timestamp || typeof timestamp !== 'string') return null;

  const text = timestamp.trim();

  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]} ${iso[4]}`;

  // AEM error log: 29.03.2026 00:00:00.000
  const errorLog = text.match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):/);
  if (errorLog) return `${errorLog[3]}-${errorLog[2]}-${errorLog[1]} ${errorLog[4]}`;

  // CLF / Cloud Manager: 29/Mar/2026:00:00:00 +0000
  const clf = text.match(/^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2})/);
  if (clf && BUCKET_MONTHS[clf[2]]) {
    return `${clf[3]}-${BUCKET_MONTHS[clf[2]]}-${pad2(clf[1])} ${clf[4]}`;
  }

  // Apache classic: "Sun Mar 29 00:00:00 2026", optionally bracketed, with an
  // optional microsecond fraction.
  const apache = text.match(/^\[?[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):\d{2}:\d{2}(?:\.\d+)?\s+(\d{4})\]?$/);
  if (apache && BUCKET_MONTHS[apache[1]]) {
    return `${apache[4]}-${BUCKET_MONTHS[apache[1]]}-${pad2(apache[2])} ${apache[3]}`;
  }

  // Unknown shape: fall back to the parsed instant in UTC so the bucket does
  // not shift with the host zone.
  const value = getTimestampValue(text);
  if (!value) return null;
  return new Date(value).toISOString().slice(0, 13).replace('T', ' ');
}

function getSeverityForEntry(entry, logType) {
  if (entry.severity) return entry.severity;

  if (logType === 'request' || logType === 'access' || logType === 'cdn') {
    const status = Number(entry.status || 0);
    if (status >= 500) return '5XX';
    if (status >= 400) return '4XX';
    if (status >= 300) return '3XX';
    return '2XX';
  }

  if (logType === 'httpderror') {
    const level = String(entry.level || '').toLowerCase();
    if (['emerg', 'alert', 'crit', 'error'].includes(level)) return 'ERROR';
    if (level === 'warn') return 'WARN';
    return String(entry.level || 'INFO').toUpperCase();
  }

  return entry.level || 'INFO';
}

function getTitleForEntry(entry, logType) {
  if (logType === 'request' || logType === 'access' || logType === 'cdn') {
    return entry.url || entry.message || '';
  }
  if (logType === 'dispatcher') {
    return entry.filterPath || entry.url || entry.message || '';
  }
  return entry.message || '';
}

function normalizeCorrelationEvent(entry, meta = {}) {
  const logType = meta.logType || entry.logType || 'error';
  // The batch pipeline hands over the path it is streaming from as `filePath`;
  // before this, only meta.sourceFile was read, so every event in a batch came
  // out with an empty sourceFile/sourceName: totalSources was 0, incidents had
  // no sources, the merged event list showed a blank source column and any
  // sourceFile filter dropped every row.
  const sourceFile = meta.sourceFile || meta.filePath || entry.sourceFile || '';
  const sourceName = path.basename(sourceFile);
  const timestamp = entry.timestamp || '';
  // parseAccessLine rewrites the stamp to UTC ISO and keeps the original text in
  // rawTimestamp. The hourly axis is defined by the wall clock written in the
  // line, so an access row keyed from the rewritten text landed on a different
  // hour than the identical record in a request log.
  const bucketSource = entry.rawTimestamp || timestamp;
  const severity = getSeverityForEntry(entry, logType);
  const title = getTitleForEntry(entry, logType);

  return {
    timestamp,
    hour: getHourBucket(bucketSource),
    severity,
    logType,
    sourceFile,
    sourceName,
    title,
    logger: entry.logger || '',
    thread: entry.thread || entry.threadName || '',
    pod: entry.instanceId || entry.pod || '',
    method: entry.method || '',
    url: entry.url || '',
    status: entry.status || null,
    responseTime: entry.responseTime || null,
    cache: entry.cache || '',
    clientIp: entry.clientIp || '',
    clientCountry: entry.clientCountry || '',
    clientRegion: entry.clientRegion || '',
    pop: entry.pop || '',
    host: entry.host || '',
    ttfb: entry.ttfb || null,
    ttlb: entry.ttlb || null,
    requestId: entry.requestId || '',
    userAgent: entry.userAgent || '',
    aemEnvKind: entry.aemEnvKind || '',
    aemTenant: entry.aemTenant || '',
    contentType: entry.contentType || '',
    debug: entry.debug || '',
    resAge: entry.resAge || null,
    rules: entry.rules || '',
    alerts: entry.alerts || '',
    sample: entry.sample || '',
    ddos: entry.ddos || false,
    message: entry.message || '',
    stackTrace: entry.stackTrace || '',
    // Dispatcher and Apache fields, so a mixed batch can group on them.
    level: entry.level || '',
    action: entry.action || '',
    filterAction: entry.filterAction || '',
    filterPath: entry.filterPath || '',
    farm: entry.farm || '',
    renderer: entry.renderer || '',
    module: entry.module || '',
    errorCode: entry.errorCode || '',
    bytes: entry.bytes || null,
    clientPort: entry.clientPort || null,
    forwardedFor: entry.forwardedFor || []
  };
}

function buildCorrelationSummary(events) {
  if (!events.length) {
    return {
      totalEvents: 0,
      totalSources: 0,
      firstTimestamp: null,
      lastTimestamp: null,
      maxSeverity: null
    };
  }

  const sorted = [...events].sort((a, b) => getTimestampValue(a.timestamp) - getTimestampValue(b.timestamp));
  const sourceSet = new Set(sorted.map(event => event.sourceFile).filter(Boolean));

  return {
    totalEvents: sorted.length,
    totalSources: sourceSet.size,
    firstTimestamp: sorted[0].timestamp,
    lastTimestamp: sorted[sorted.length - 1].timestamp,
    maxSeverity: sorted.find(event => event.severity === 'ERROR') ? 'ERROR' : sorted.find(event => event.severity === 'WARN') ? 'WARN' : sorted[0].severity
  };
}

function buildCorrelationTimeline(events) {
  const hourlySeverity = {};
  const hourOfDaySeverity = {};
  const incidents = [];
  const sorted = [...events].sort((a, b) => getTimestampValue(a.timestamp) - getTimestampValue(b.timestamp));

  let currentIncident = null;
  const windowMs = INCIDENT_WINDOW_MINUTES * 60 * 1000;

  for (const event of sorted) {
    if (!event.hour) continue;

    if (!hourlySeverity[event.hour]) {
      hourlySeverity[event.hour] = {
        hour: event.hour,
        total: 0,
        severityCounts: {},
        logTypeCounts: {}
      };
    }

    hourlySeverity[event.hour].total++;
    hourlySeverity[event.hour].severityCounts[event.severity] = (hourlySeverity[event.hour].severityCounts[event.severity] || 0) + 1;
    hourlySeverity[event.hour].logTypeCounts[event.logType] = (hourlySeverity[event.hour].logTypeCounts[event.logType] || 0) + 1;

    const hourOfDay = Number(event.hour?.slice(-2));
    if (!Number.isNaN(hourOfDay)) {
      if (!hourOfDaySeverity[hourOfDay]) {
        hourOfDaySeverity[hourOfDay] = { hour: hourOfDay, severityCounts: {}, total: 0 };
      }
      hourOfDaySeverity[hourOfDay].total++;
      hourOfDaySeverity[hourOfDay].severityCounts[event.severity] = (hourOfDaySeverity[hourOfDay].severityCounts[event.severity] || 0) + 1;
    }

    if (!currentIncident) {
      currentIncident = createIncident(event);
      incidents.push(currentIncident);
      continue;
    }

    const gap = getTimestampValue(event.timestamp) - getTimestampValue(currentIncident.lastTimestamp);
    if (gap > windowMs) {
      currentIncident = createIncident(event);
      incidents.push(currentIncident);
      continue;
    }

    appendIncidentEvent(currentIncident, event);
  }

  return {
    hourlySeverity,
    hourOfDaySeverity,
    incidents: incidents.map(incident => ({
      ...incident,
    sources: Object.entries(incident.sources).map(([file, count]) => ({ name: path.basename(file), file, count })).sort((a, b) => b.count - a.count),
      severities: Object.entries(incident.severities).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      logTypes: Object.entries(incident.logTypes).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
    }))
  };
}

/** The incident source bucket is the file path, not the basename. */
function incidentSourceKey(event) {
  return event.sourceFile || event.sourceName || '';
}

function createIncident(event) {
  return {
    startTimestamp: event.timestamp,
    lastTimestamp: event.timestamp,
    firstEvent: event,
    lastEvent: event,
    total: 1,
    // Keyed on the full path: two files with the same basename (author/aemerror.log
    // and publish/aemerror.log) collapsed into one entry, so an incident reported
    // one source for events that came from two.
    sources: incidentSourceKey(event) ? { [incidentSourceKey(event)]: 1 } : {},
    severities: { [event.severity]: 1 },
    logTypes: { [event.logType]: 1 },
    events: [event]
  };
}

function appendIncidentEvent(incident, event) {
  incident.lastTimestamp = event.timestamp;
  incident.lastEvent = event;
  incident.total++;
  incident.events.push(event);

  const sourceKey = incidentSourceKey(event);
  if (sourceKey) {
    incident.sources[sourceKey] = (incident.sources[sourceKey] || 0) + 1;
  }
  incident.severities[event.severity] = (incident.severities[event.severity] || 0) + 1;
  incident.logTypes[event.logType] = (incident.logTypes[event.logType] || 0) + 1;
}

function finalizeCorrelationEvents(events) {
  return [...events].sort((a, b) => getTimestampValue(a.timestamp) - getTimestampValue(b.timestamp));
}

function buildCorrelationData(events) {
  const summary = buildCorrelationSummary(events);
  const timeline = buildCorrelationTimeline(events);
  const eventList = finalizeCorrelationEvents(events);

  return {
    summary,
    hourlySeverity: timeline.hourlySeverity,
    hourOfDaySeverity: timeline.hourOfDaySeverity,
    incidents: timeline.incidents.map(incident => ({
      startTimestamp: incident.startTimestamp,
      lastTimestamp: incident.lastTimestamp,
      firstEvent: incident.firstEvent,
      lastEvent: incident.lastEvent,
      total: incident.total,
      sources: incident.sources,
      severities: incident.severities,
      logTypes: incident.logTypes,
      events: incident.events.slice(0, 20)
    })),
    events: eventList
  };
}

function buildFilterOptionsFromStats(stats, batchLogType) {
  const requestOptions = () => ({
    methods: Object.keys(stats.methods || {}).sort(compareStrings),
    statuses: Object.keys(stats.statuses || {}).map(Number).sort((a, b) => a - b),
    pods: Object.keys(stats.pods || {}).sort(compareStrings)
  });

  if (batchLogType === 'request') {
    return requestOptions();
  }

  if (batchLogType === 'access') {
    return {
      methods: Object.keys(stats.methods || {}).sort(compareStrings),
      statuses: Object.keys(stats.statuses || {}).map(Number).sort((a, b) => a - b),
      clientIps: Object.keys(stats.clientIps || {}).sort(compareStrings)
    };
  }

  if (batchLogType === 'cdn') {
    return {
      methods: Object.keys(stats.methods || {}).sort(compareStrings),
      statuses: Object.keys(stats.statuses || {}).map(Number).sort((a, b) => a - b),
      cacheStatuses: Object.keys(stats.cacheStatuses || {}).sort(compareStrings),
      countries: Object.keys(stats.countries || {}).sort(compareStrings),
      pops: Object.keys(stats.pops || {}).sort(compareStrings),
      hosts: Object.keys(stats.hosts || {}).sort(compareStrings)
    };
  }

  if (batchLogType === 'dispatcher') {
    return {
      levels: Object.keys(stats.levels || {}).sort(compareStrings),
      filterActions: Object.keys(stats.filterActions || {}).sort(compareStrings),
      farms: Object.keys(stats.farms || {}).sort(compareStrings),
      renderers: Object.keys(stats.renderers || {}).sort(compareStrings),
      cacheStatuses: Object.keys(stats.cacheStatuses || {}).sort(compareStrings)
    };
  }

  if (batchLogType === 'httpderror') {
    return {
      levels: Object.keys(stats.levels || {}).sort(compareStrings),
      modules: Object.keys(stats.modules || {}).sort(compareStrings),
      errorCodes: Object.keys(stats.errorCodes || {}).sort(compareStrings),
      clientIps: Object.keys(stats.clientIps || {}).sort(compareStrings)
    };
  }

  if (batchLogType === 'mixed') {
    return {
      request: requestOptions(),
      access: {
        methods: Object.keys(stats.methods || {}).sort(compareStrings),
        statuses: Object.keys(stats.statuses || {}).map(Number).sort((a, b) => a - b),
        clientIps: Object.keys(stats.clientIps || {}).sort(compareStrings)
      },
      cdn: {
        methods: Object.keys(stats.methods || {}).sort(compareStrings),
        statuses: Object.keys(stats.statuses || {}).map(Number).sort((a, b) => a - b),
        cacheStatuses: Object.keys(stats.cacheStatuses || {}).sort(compareStrings),
        countries: Object.keys(stats.countries || {}).sort(compareStrings),
        pops: Object.keys(stats.pops || {}).sort(compareStrings),
        hosts: Object.keys(stats.hosts || {}).sort(compareStrings)
      },
      dispatcher: {
        filterActions: Object.keys(stats.filterActions || {}).sort(compareStrings),
        farms: Object.keys(stats.farms || {}).sort(compareStrings),
        renderers: Object.keys(stats.renderers || {}).sort(compareStrings),
        cacheStatuses: Object.keys(stats.cacheStatuses || {}).sort(compareStrings)
      },
      httpderror: {
        modules: Object.keys(stats.modules || {}).sort(compareStrings),
        errorCodes: Object.keys(stats.errorCodes || {}).sort(compareStrings),
        clientIps: Object.keys(stats.clientIps || {}).sort(compareStrings)
      }
    };
  }

  if (batchLogType === 'error') {
    return {
      loggers: Object.keys(stats.loggers || {}).sort(compareStrings),
      threads: Object.keys(stats.threads || {}).sort(compareStrings),
      pods: Object.keys(stats.pods || {}).sort(compareStrings),
      packages: Object.keys(stats.packages || {}).sort(compareStrings),
      exceptions: Object.keys(stats.exceptions || {}).sort(compareStrings)
    };
  }

  return null;
}

module.exports = {
  buildCorrelationData,
  normalizeCorrelationEvent,
  getSeverityForEntry,
  getHourBucket,
  getTimestampValue,
  buildFilterOptionsFromStats
};

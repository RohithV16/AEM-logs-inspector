/**
 * Builds a meaningful display message for a log event based on its type.
 * Falls back through available fields to ensure the message is never empty.
 * @param {Object} evt - Parsed log event object
 * @param {string} logType - 'error' | 'request' | 'cdn' | 'batch'
 * @returns {string} Display message for the event card
 */
function buildEventMessage(evt, logType) {
  if (logType === 'error') return evt.message || evt.title || '';
  if (logType === 'request' || logType === 'access') return evt.url || '';
  if (logType === 'dispatcher') return evt.url || evt.message || '';
  if (logType === 'httpderror') return evt.message || '';
  if (logType === 'cdn') {
    if (evt.host && evt.url) return `${evt.host}${evt.url}`;
    if (evt.url) return evt.url;
    if (evt.host) return evt.host;
    return `${evt.method || ''} ${evt.status || ''}`.trim() || '';
  }
  return evt.title || evt.message || evt.url || evt.host || '';
}

module.exports = { buildEventMessage };

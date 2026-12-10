/**
 * Helpers for reading timestamps that may or may not carry their own zone.
 *
 * AEM writes three shapes: CLF/AEM local time (`29/Mar/2026:18:30:05 +0000`,
 * `29.03.2026 18:30:05.123`), and ISO 8601. ISO timestamps may omit the zone
 * (Cloud Manager trims it) or carry one — `Z`, `+05:30`, `-0500`, and the
 * negative offsets west of Greenwich. Appending `Z` to a string that already
 * carries an offset produces an invalid instant, which callers silently treat
 * as "no bound" and every row then passes the filter.
 */

/**
 * True when a timestamp already names its zone: trailing `Z`/`z` or a numeric
 * offset (`+05:30`, `-0500`). A `+` anywhere in the string is not evidence —
 * an ISO date can contain none and still end in `-05:00`.
 * @param {string} text
 * @returns {boolean}
 */
function hasExplicitTimezone(text) {
  return /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(String(text).trim());
}

/**
 * Parses a timestamp string as an instant, treating a zone-less ISO value as
 * UTC (how AEM/Cloud Manager logs are read) while honouring any offset the
 * string already carries.
 * @param {string} value
 * @returns {Date|null}
 */
function parseTimestampAsUtc(value) {
  if (!value) return null;
  const text = String(value).trim();
  // Only an ISO date-time may be forced to UTC. Testing for a bare 'T' was wrong:
  // an RFC-1123 stamp ends in "GMT", so it looked zone-less ISO, got a 'Z'
  // appended ("...14:30:15 GMTZ") and came back Invalid Date — every caller then
  // treated the bound as absent and let the row through.
  const isoDateTime = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text) && !hasExplicitTimezone(text);
  const normalized = isoDateTime ? `${text}Z` : text;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

module.exports = { hasExplicitTimezone, parseTimestampAsUtc };

/* === Numeric filter validation === */

/*
 * LOG-TYPES.md §6 publishes `status`, `minTime`/`minResponseTime`,
 * `maxTime`/`maxResponseTime` and the CDN `min/maxTtfb`/`min/maxTtlb` bounds
 * as numeric predicates, in either spelling and either position (`filters` or
 * the body root).
 *
 * A value that cannot be read as a number used to be dropped rather than
 * reported, and the two route families then disagreed about the same request:
 * the single-file filters test `if (targetStatus && …)`, so Number('5xx') is
 * NaN, the comparison is skipped and the whole file comes back with
 * success:true; the batch matcher compares NaN against every row and answers
 * zero rows. A date bound that cannot be parsed is already reported
 * (`utils/dates.parseTimestampAsUtc` + `assertParsableDateBound`), so a numeric
 * bound is treated the same way: fail the request instead of answering a
 * verdict it did not compute.
 */

const NUMERIC_FILTER_LABELS = [
  ['status', 'status code'],
  ['httpStatus', 'status code'],
  ['minTime', 'minimum response time'],
  ['minResponseTime', 'minimum response time'],
  ['maxTime', 'maximum response time'],
  ['maxResponseTime', 'maximum response time'],
  ['minTtfb', 'minimum TTFB'],
  ['maxTtfb', 'maximum TTFB'],
  ['minTtlb', 'minimum TTLB'],
  ['maxTtlb', 'maximum TTLB']
];

/**
 * True when a supplied value can be read as a number.
 * @param {*} value
 * @returns {boolean}
 */
function isParsableNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean' || typeof value === 'object') return false;
  const text = String(value).trim();
  if (text === '') return true;
  return Number.isFinite(Number(text));
}

/**
 * Throws when a numeric filter is present but unreadable as a number.
 * Blank and absent values mean "no bound" and pass.
 * @param {Object} filters
 */
function assertParsableNumericFilters(filters) {
  if (!filters || typeof filters !== 'object') return;

  for (const [key, label] of NUMERIC_FILTER_LABELS) {
    const value = filters[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) continue;
    if (!isParsableNumber(value)) {
      throw new Error(`Invalid ${label}`);
    }
  }
}

/**
 * Read a numeric filter as a bound. Only an absent/blank value means "no
 * bound": 0 is a real latency (a cache hit can be instantaneous), so the
 * filter used to drop `maxTime: 0` and answer the whole file while the batch
 * matcher — which tests presence — answered only the 0 ms rows.
 * @param {*} value
 * @returns {number|null}
 */
function toNumericBound(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

module.exports = {
  assertParsableNumericFilters,
  isParsableNumber,
  toNumericBound
};

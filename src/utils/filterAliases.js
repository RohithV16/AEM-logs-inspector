/* One alias vocabulary for every route (IMP-11).
 *
 * LOG-TYPES.md §6 publishes each pair as the same filter in two spellings:
 * `status`/`httpStatus`, `minResponseTime`/`minTime`, `maxResponseTime`/`maxTime`,
 * `cache`/`cacheStatus`, `country`/`clientCountry`, `level`/`severity`,
 * `clientIp`/`ip`.
 *
 * The routes each grew their own copy with a different precedence
 * (`httpStatus || status` on one, "canonical wins unless blank" on another), so
 * `{status: 500, httpStatus: 404}` selected 500 rows on /api/filter and the 404
 * rows in the batch export.
 *
 * Rule applied everywhere: an explicitly supplied canonical value wins the
 * disagreement; otherwise the value is taken from whichever spelling was sent.
 * Both spellings are then populated, because the layers below do not agree on
 * which name is canonical either — `buildRequestFilter` reads `minTime`, the
 * batch matcher reads `minResponseTime`. Fanning the value out means one
 * normalisation serves every consumer instead of a fifth precedence table.
 */

const ALIAS_PAIRS = [
  ['status', 'httpStatus'],
  ['minResponseTime', 'minTime'],
  ['maxResponseTime', 'maxTime'],
  ['cache', 'cacheStatus'],
  ['country', 'clientCountry'],
  ['level', 'severity'],
  ['clientIp', 'ip']
];

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

/**
 * Populates both spellings of every alias pair from whichever was supplied.
 * Never mutates the input.
 * @param {Object} filters
 * @returns {Object}
 */
function normalizeFilterAliases(filters = {}) {
  const normalized = { ...(filters || {}) };
  for (const [canonical, alias] of ALIAS_PAIRS) {
    const value = !isBlank(normalized[canonical]) ? normalized[canonical] : normalized[alias];
    if (isBlank(value)) continue;
    normalized[canonical] = value;
    normalized[alias] = value;
  }
  return normalized;
}

module.exports = { ALIAS_PAIRS, normalizeFilterAliases, isBlank };

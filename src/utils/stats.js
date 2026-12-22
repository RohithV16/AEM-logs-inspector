/**
 * Nearest-rank percentile: the p-th percentile is the ceil(p*n)-th smallest
 * value. `Math.floor(n*p)` is wrong — it returns rank floor(n*p)+1, so p95
 * comes back as the maximum for any file with 20 or fewer samples.
 *
 * Empty input means "not measured" and returns null, never 0: a fabricated
 * zero claims a measurement the log never carried.
 *
 * One definition, used by every service and route (IMP-10).
 *
 * @param {number[]} sorted ascending samples
 * @param {number} p 0..1
 * @returns {number|null}
 */
function nearestRank(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  const rank = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
}

module.exports = { nearestRank };

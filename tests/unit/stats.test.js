const { nearestRank } = require('../../src/utils/stats');

/* One percentile definition for every summary (IMP-10). */
describe('nearestRank', () => {
  test('no samples means "not measured"', () => {
    expect(nearestRank([], 0.5)).toBeNull();
    expect(nearestRank(null, 0.95)).toBeNull();
    expect(nearestRank(undefined, 0.99)).toBeNull();
  });

  test('one sample is every percentile', () => {
    expect(nearestRank([42], 0.5)).toBe(42);
    expect(nearestRank([42], 0.95)).toBe(42);
    expect(nearestRank([42], 0.99)).toBe(42);
  });

  test('1..20 uses ceil rank, not floor', () => {
    const sorted = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(nearestRank(sorted, 0.5)).toBe(10);
    expect(nearestRank(sorted, 0.95)).toBe(19);
    expect(nearestRank(sorted, 0.99)).toBe(20);
  });

  test('the extremes clamp to the sample range', () => {
    const sorted = [5, 10, 15];
    expect(nearestRank(sorted, 0)).toBe(5);
    expect(nearestRank(sorted, 1)).toBe(15);
  });
});

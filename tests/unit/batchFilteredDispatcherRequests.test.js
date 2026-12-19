const path = require('path');
const { analyzeBatch } = require('../../src/services/batchAnalysisService');
const {
  analyzeLogBatchFilters,
  getLogBatchPage
} = require('../../src/services/multiErrorAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const FILES = [
  path.join(FIXTURES, 'dispatcher_aemdispatcher.log'),
  path.join(FIXTURES, 'dispatcher_cm_cd.log')
];

/* 1743d4d taught the batch tracker that a dispatcher record carrying a request
   line is a request (the admission ALLOW/BLOCK rows are not), so
   /api/analyze/batch counts six requests for these two files. The filtered
   accumulator behind /api/filter/batch and /api/raw-events/batch was not given
   the same rule: it answered totalRequests 0 next to totalEvents 9, and the
   hourly bucket said requests: 0 while the analysis timeline of the same rows
   said requests: 1. */
describe('filtered batch dispatcher requests', () => {
  test('the filtered summary counts the dispatcher requests the analysis counts', async () => {
    const analysed = await analyzeBatch(FILES);
    const filtered = await analyzeLogBatchFilters(FILES);
    const page = await getLogBatchPage(FILES, {}, {});

    expect(analysed.summary.totalRequests).toBe(6);
    expect(filtered.summary.totalRequests).toBe(analysed.summary.totalRequests);
    expect(page.summary.totalRequests).toBe(analysed.summary.totalRequests);

    // The hourly bucket is defined by the rows: one request line in the classic
    // fixture, five in the Cloud Manager one.
    expect(analysed.sources[0].timeline['2026-03-29 00'].requests).toBe(1);
    expect(filtered.timeline['2026-03-29 00'].requests).toBe(1);
    expect(Object.values(filtered.timeline).reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(6);
  });

  test('a mixed batch keeps the dispatcher requests in its filtered total', async () => {
    const mixedFiles = [
      path.join(FIXTURES, 'dispatcher_aemdispatcher.log'),
      path.join(FIXTURES, 'dispatcher_httpderror.log')
    ];

    const analysed = await analyzeBatch(mixedFiles);
    const filtered = await analyzeLogBatchFilters(mixedFiles);

    expect(analysed.summary.totalRequests).toBe(1);
    expect(filtered.summary.totalRequests).toBe(analysed.summary.totalRequests);
  });
});

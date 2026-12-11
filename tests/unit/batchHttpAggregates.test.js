const path = require('path');

const { analyzeBatch } = require('../../src/services/batchAnalysisService');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');
const {
  analyzeLogBatch,
  analyzeLogBatchFilters,
  getLogBatchPage
} = require('../../src/services/multiErrorAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const LATENCY_KEYS = [
  'avgResponseTime',
  'p50ResponseTime',
  'p95ResponseTime',
  'p99ResponseTime',
  'slowRequests',
  'totalBytes'
];

const pickLatency = (summary = {}) =>
  LATENCY_KEYS.reduce((acc, key) => ({ ...acc, [key]: summary[key] }), {});

/* LOG-TYPES.md §6: "A batch summary and the single-file summary of the same
   access log now carry the same aggregates: totalRequests, avgResponseTime,
   p50/p95/p99, slowRequests, totalBytes." The trackers and the filtered/page
   accumulators only ever carried the access samples; a request batch published
   no latency at all and /api/filter/batch plus /api/raw-events/batch published
   none even for access rows. */
describe('batch HTTP latency aggregates', () => {
  const accessFiles = [
    path.join(FIXTURES, 'author_aemaccess.log'),
    path.join(FIXTURES, 'publish_httpdaccess.log')
  ];
  const requestFiles = [
    path.join(FIXTURES, 'author_aemrequest.log'),
    path.join(FIXTURES, 'author_aemrequest_2009.log')
  ];

  test('a request batch publishes the latency its rows carry, like the single-file summary', async () => {
    const singleA = await analyzeResolvedLogFile(requestFiles[0]);
    const singleB = await analyzeResolvedLogFile(requestFiles[1]);
    const batch = await analyzeBatch(requestFiles);

    expect(singleA.payload.summary.avgResponseTime).toBe(771);
    expect(singleA.payload.summary.slowRequests).toBe(1);
    // Samples 42 / 1500 / 33ms: merged average 525ms, p50 42ms, p95 1500ms.
    expect(batch.summary.totalRequests).toBe(4);
    expect(pickLatency(batch.summary)).toEqual({
      avgResponseTime: 525,
      p50ResponseTime: 42,
      p95ResponseTime: 1500,
      p99ResponseTime: 1500,
      slowRequests: 1,
      totalBytes: singleA.payload.summary.totalBytes + singleB.payload.summary.totalBytes
    });
    // Per-source summaries carry the same fields as the single-file view.
    expect(batch.sources[0].summary.avgResponseTime).toBe(771);
    expect(batch.sources[1].summary.avgResponseTime).toBe(33);
  });

  test('the filtered and paged request summary agrees with the analysed one', async () => {
    const analysed = await analyzeLogBatch(requestFiles);
    const filtered = await analyzeLogBatchFilters(requestFiles, {});
    const page = await getLogBatchPage(requestFiles, { page: 1, perPage: 50 });

    expect(pickLatency(filtered.summary)).toEqual(pickLatency(analysed.summary));
    expect(pickLatency(page.summary)).toEqual(pickLatency(analysed.summary));
    expect(page.total).toBe(4);
  });

  test('an access batch keeps the latency and transfer aggregates on every batch route', async () => {
    const analysed = await analyzeLogBatch(accessFiles);
    const filtered = await analyzeLogBatchFilters(accessFiles, {});
    const page = await getLogBatchPage(accessFiles, { page: 1, perPage: 50 });

    // Only publish_httpdaccess.log carries durations (0.008ms x 1 sample); the
    // author access file has no timing column and contributes none.
    expect(analysed.summary.totalRequests).toBe(4);
    expect(pickLatency(analysed.summary)).toEqual({
      avgResponseTime: 0,
      p50ResponseTime: 0.008,
      p95ResponseTime: 0.008,
      p99ResponseTime: 0.008,
      slowRequests: 0,
      totalBytes: 2496
    });
    expect(pickLatency(filtered.summary)).toEqual(pickLatency(analysed.summary));
    expect(pickLatency(page.summary)).toEqual(pickLatency(analysed.summary));
  });
});

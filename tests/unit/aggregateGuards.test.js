const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzeRequestLog } = require('../../src/services/requestLogService');
const { analyzeCDNLog } = require('../../src/services/cdnLogService');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

describe('aggregate guards (no NaN in summaries)', () => {
  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-guards-'));
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('CDN without timing fields reports zero averages, not NaN (issue #21)', async () => {
    const result = await analyzeCDNLog(path.join(FIXTURES, 'cdn_2026-03-29.log'));

    expect(result.summary.totalRequests).toBe(2);
    expect(Number.isNaN(result.summary.avgTtfb)).toBe(false);
    expect(Number.isNaN(result.summary.avgTtlb)).toBe(false);
    expect(result.summary.avgTtfb).toBe(0);
    expect(result.summary.avgTtlb).toBe(0);
    expect(result.summary.cacheHitRatio).toBe('50.0');
  });

  test('CDN timing still averages when present', async () => {
    const file = path.join(tempDir, 'cdn_timed.log');
    fs.writeFileSync(file, [
      JSON.stringify({ timestamp: '2026-03-29T00:00:00Z', status: 200, ttfb: 10, ttlb: 40, cache: 'HIT', url: '/a' }),
      JSON.stringify({ timestamp: '2026-03-29T00:00:01Z', status: 200, ttfb: 30, ttlb: 60, cache: 'MISS', url: '/b' })
    ].join('\n'));

    const result = await analyzeCDNLog(file);
    expect(result.summary.avgTtfb).toBe(20);
    expect(result.summary.avgTtlb).toBe(50);
  });

  test('a request log with no response lines reports null average, not NaN (issue #22)', async () => {
    const file = path.join(tempDir, 'request-truncated.log');
    fs.writeFileSync(file, [
      '29/Mar/2026:00:00:00 +0000 [1] -> GET /content/site.html HTTP/1.1 [cm-p167805-e1796674-aem-author-5795b955bb-6slp7]',
      '29/Mar/2026:00:00:02 +0000 [2] -> POST /content/site.json HTTP/1.1 [cm-p167805-e1796674-aem-author-5795b955bb-6slp7]'
    ].join('\n'));

    const result = await analyzeRequestLog(file);
    expect(result.summary.totalRequests).toBe(2);
    expect(Number.isNaN(result.summary.avgResponseTime)).toBe(false);
    // No response line = nothing measured. Null says so; 0 ms claimed a sample.
    expect(result.summary.avgResponseTime).toBeNull();
    expect(result.summary.p95ResponseTime).toBeNull();
  });

  test('the CLI payload for a timing-less CDN file carries numbers, not null', async () => {
    const { payload } = await analyzeResolvedLogFile(path.join(FIXTURES, 'cdn_2026-03-29.log'));
    expect(payload.summary.avgTtfb).toBe(0);
    expect(payload.summary.avgTtlb).toBe(0);
  });
});

describe('response-time percentiles use nearest-rank', () => {
  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-percentiles-'));
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('p50/p95/p99 on 20 timed requests', async () => {
    const lines = [];
    for (let i = 1; i <= 20; i++) {
      const thread = String(i);
      lines.push(`29/Mar/2026:00:00:${String(i).padStart(2, '0')} +0000 [${thread}] -> GET /content/p${i} HTTP/1.1`);
      lines.push(`29/Mar/2026:00:00:${String(i).padStart(2, '0')} +0000 [${thread}] <- 200 text/html ${i}ms`);
    }
    const file = path.join(tempDir, 'request-20.log');
    fs.writeFileSync(file, lines.join('\n'));

    const result = await analyzeRequestLog(file);
    expect(result.summary.totalRequests).toBe(20);
    // Values 1..20: p50 = 10th smallest, p95 = 19th, p99 = 20th (max).
    expect(result.summary.p50ResponseTime).toBe(10);
    expect(result.summary.p95ResponseTime).toBe(19);
    expect(result.summary.p99ResponseTime).toBe(20);
  });

  test('a single sample reports itself for every percentile', async () => {
    const file = path.join(tempDir, 'request-1.log');
    fs.writeFileSync(file, [
      '29/Mar/2026:00:00:00 +0000 [1] -> GET /content/only HTTP/1.1',
      '29/Mar/2026:00:00:01 +0000 [1] <- 200 text/html 42ms'
    ].join('\n'));

    const result = await analyzeRequestLog(file);
    expect(result.summary.p50ResponseTime).toBe(42);
    expect(result.summary.p95ResponseTime).toBe(42);
    expect(result.summary.p99ResponseTime).toBe(42);
  });
});

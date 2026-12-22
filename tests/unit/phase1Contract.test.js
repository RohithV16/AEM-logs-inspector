const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

/* Phase 1 of docs/IMPROVEMENT-PLAN.md: the route contract items that used to
   answer differently for the same request. */

const ROOT = path.join(__dirname, '..', '..');
const FIXTURES = path.join(__dirname, '..', 'fixtures');

function buildServer() {
  const app = express();
  app.use(express.json({ limit: '200mb' }));
  app.use('/api', require(path.join(ROOT, 'src/routes/multiError'))());
  app.use('/api', require(path.join(ROOT, 'src/routes/events'))());
  app.use('/api', require(path.join(ROOT, 'src/routes/filter'))());
  app.use('/api', require(path.join(ROOT, 'src/routes/cloudManager')).createCloudManagerRouter());
  return app;
}

describe('phase 1 contract', () => {
  let server;
  let base;
  let tempDir;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-'));
    server = buildServer().listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function post(route, body) {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  }

  test('/api/analyze/batch applies the filters it is handed (IMP-21)', async () => {
    const input = [path.join(FIXTURES, 'cdn_2026-03-29.log'), path.join(FIXTURES, 'batch_cache_alias_cdn.log')];

    const unfiltered = await post('/api/analyze/batch', { input });
    const filtered = await post('/api/analyze/batch', { input, filters: { cache: 'MISS' } });
    const alias = await post('/api/analyze/batch', { input, filters: { cacheStatus: 'MISS' } });
    const filterRoute = await post('/api/filter/batch', { input, filters: { cache: 'MISS' } });

    expect(filtered.body.summary.totalEvents).toBeLessThan(unfiltered.body.summary.totalEvents);
    expect(alias.body.summary.totalEvents).toBe(filtered.body.summary.totalEvents);
    // The same body must get the same verdict from both batch routes.
    expect(filtered.body.summary.totalEvents).toBe(filterRoute.body.summary.totalEvents);
  });

  test('/api/analyze/batch honours a date bound (IMP-21)', async () => {
    const input = [path.join(FIXTURES, 'author_aemerror.log'), path.join(FIXTURES, 'aemerror_iso_offset.log')];
    const bounded = await post('/api/analyze/batch', { input, from: '2030-01-01T00:00:00Z' });
    expect(bounded.body.summary.totalEvents).toBe(0);
  });

  test('severity is level on the single-file routes (IMP-22)', async () => {
    const filePath = path.join(FIXTURES, 'author_aemerror.log');
    const byLevel = await post('/api/raw-events', { filePath, level: 'WARN' });
    const bySeverity = await post('/api/raw-events', { filePath, severity: 'WARN' });
    const filterLevel = await post('/api/filter', { filePath, filters: { level: 'WARN' } });
    const filterSeverity = await post('/api/filter', { filePath, filters: { severity: 'WARN' } });

    expect(bySeverity.body.total).toBe(byLevel.body.total);
    expect(filterSeverity.body.summary.totalWarnings).toBe(filterLevel.body.summary.totalWarnings);
    expect(byLevel.body.total).toBeGreaterThan(0);
  });

  test('the dead validation route is gone instead of lying (IMP-17)', async () => {
    const res = await fetch(`${base}/api/cloudmanager/validate-output-directory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outputDirectory: '/tmp/x' })
    });
    expect(res.status).toBe(404);
  });

  test('the CLI prints n/a for a CDN summary with no timing sample (IMP-34)', async () => {
    const { printAnalysisPayload } = require('../../src/index');
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      printAnalysisPayload({
        logType: 'cdn',
        summary: { totalRequests: 2, avgTtfb: 0, avgTtlb: 0, ttfbSamples: 0, ttlbSamples: 0, cacheHitRatio: '0.0' },
        statuses: {},
        results: []
      });
      const printed = log.mock.calls.map(call => call.join(' '));
      expect(printed.some(line => /Avg TTFB:\s+n\/a/.test(line))).toBe(true);
      expect(printed.some(line => /Avg TTLB:\s+n\/a/.test(line))).toBe(true);

      log.mockClear();
      printAnalysisPayload({
        logType: 'cdn',
        summary: { totalRequests: 2, avgTtfb: 12, avgTtlb: 40, ttfbSamples: 2, ttlbSamples: 2, cacheHitRatio: '50.0' },
        statuses: {},
        results: []
      });
      const timed = log.mock.calls.map(call => call.join(' '));
      expect(timed.some(line => /Avg TTFB:\s+12 ms/.test(line))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });
});

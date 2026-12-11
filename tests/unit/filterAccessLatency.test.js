const path = require('path');
const express = require('express');
const createFilterRouter = require('../../src/routes/filter');
const { analyzeRequestLog } = require('../../src/services/requestLogService');
const { clearCache } = require('../../src/utils/analysisCache');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
// Two access lines, both with the status field "-" and a duration (1200ms, 1800ms).
const UNKNOWN_STATUS_TIMING = path.join(FIXTURES, 'publish_httpdaccess_unknown_status_timing.log');

describe('filtered access summary latency', () => {
  let app;
  let server;
  let baseUrl;

  beforeAll((done) => {
    app = express();
    app.use(express.json());
    app.use('/api', createFilterRouter());
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  beforeEach(() => {
    clearCache();
  });

  async function post(endpoint, payload) {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return { status: response.status, body: await response.json() };
  }

  test('keeps latency when the status is "-" instead of reporting null', async () => {
    const res = await post('/api/filter', { filePath: UNKNOWN_STATUS_TIMING, filters: {} });

    expect(res.status).toBe(200);
    expect(res.body.logType).toBe('access');
    expect(res.body.summary.totalRequests).toBe(2);
    expect(res.body.summary.avgResponseTime).toBe(1500);
  });

  test('the filtered average matches the full analysis for the same file', async () => {
    const filtered = await post('/api/filter', { filePath: UNKNOWN_STATUS_TIMING, filters: { method: 'GET' } });
    const analyzed = await analyzeRequestLog(UNKNOWN_STATUS_TIMING);

    expect(filtered.body.summary.totalRequests).toBe(analyzed.summary.totalRequests);
    expect(filtered.body.summary.avgResponseTime).toBe(analyzed.summary.avgResponseTime);
    expect(analyzed.summary.avgResponseTime).toBe(1500);
  });

  test('a filter matching nothing reports null, never NaN', async () => {
    const res = await post('/api/filter', { filePath: UNKNOWN_STATUS_TIMING, filters: { status: 404 } });

    expect(res.body.summary.totalRequests).toBe(0);
    // Nothing matched, so nothing was measured: null (and never NaN).
    expect(res.body.summary.avgResponseTime).toBeNull();
    expect(Number.isNaN(res.body.summary.avgResponseTime)).toBe(false);
  });
});

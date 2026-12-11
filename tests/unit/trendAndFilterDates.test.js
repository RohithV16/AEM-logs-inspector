const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const createFilterRouter = require('../../src/routes/filter');
const { getTrendComparison } = require('../../src/analyzer');
const { clearCache } = require('../../src/utils/analysisCache');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ERROR_LOG = path.join(FIXTURES, 'author_aemerror.log');
const NEGATIVE_OFFSET_LOG = path.join(FIXTURES, 'aemerror_iso_negative_offset.log');

describe('trend and filter date handling', () => {
  let app;
  let server;
  let baseUrl;

  beforeAll((done) => {
    app = express();
    app.use(express.json());
    app.use('/api', createFilterRouter());
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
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

  test('getTrendComparison buckets AEM DD.MM.YYYY timestamps by ISO date (issue #23)', async () => {
    const trend = await getTrendComparison(ERROR_LOG, 4000);

    expect(trend.trend).toEqual([{ date: '2026-04-05', errors: 1, warnings: 1 }]);
    expect(trend.totalErrors).toBe(1);
    expect(trend.totalWarnings).toBe(1);
  });

  test('getTrendComparison excludes entries older than the window', async () => {
    const trend = await getTrendComparison(ERROR_LOG, 1);
    expect(trend.trend).toEqual([]);
    expect(trend.totalErrors).toBe(0);
    expect(trend.totalWarnings).toBe(0);
  });

  test('POST /api/trend returns the daily bucket for an AEM error log', async () => {
    const res = await post('/api/trend', { filePath: ERROR_LOG, days: 4000 });
    expect(res.body.success).toBe(true);
    expect(res.body.trend.trend).toEqual([{ date: '2026-04-05', errors: 1, warnings: 1 }]);
  });

  test('startDate is applied by /api/filter instead of ignored (issue #24)', async () => {
    const res = await post('/api/filter', {
      filePath: ERROR_LOG,
      filters: { startDate: '2030-01-01T00:00:00.000Z' }
    });

    expect(res.body.success).toBe(true);
    expect(res.body.summary.totalErrors).toBe(0);
    expect(res.body.summary.totalWarnings).toBe(0);
    expect(res.body.results).toEqual([]);
  });

  test('endDate is applied by /api/filter', async () => {
    const res = await post('/api/filter', {
      filePath: ERROR_LOG,
      filters: { endDate: '2020-01-01T00:00:00.000Z' }
    });

    expect(res.body.success).toBe(true);
    expect(res.body.summary.totalErrors).toBe(0);
    expect(res.body.results).toEqual([]);
  });

  test('startDate before the log keeps every entry', async () => {
    const res = await post('/api/filter', {
      filePath: ERROR_LOG,
      filters: { startDate: '2000-01-01T00:00:00.000Z' }
    });

    expect(res.body.success).toBe(true);
    expect(res.body.summary.totalErrors).toBe(1);
    expect(res.body.summary.totalWarnings).toBe(1);
  });

  test('a malformed startDate is still rejected', async () => {
    const res = await post('/api/filter', {
      filePath: ERROR_LOG,
      filters: { startDate: 'not-a-date' }
    });

    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/Invalid start date/i);
  });

  /* `from`/`to` are the documented names, and the route copies startDate into
     from; validating only the startDate branch meant a bad `from` was treated
     as no bound and the whole file came back with success:true. */
  test('a malformed from bound is reported instead of ignored', async () => {
    const res = await post('/api/filter', {
      filePath: ERROR_LOG,
      filters: { from: 'not-a-date' }
    });

    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/Invalid from date/i);
  });

  test('a malformed to bound is reported for a request log', async () => {
    const res = await post('/api/filter', {
      filePath: path.join(FIXTURES, 'author_aemrequest.log'),
      filters: { to: 'not-a-date' }
    });

    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/Invalid to date/i);
  });

  /* An AEM author in a western zone writes ISO timestamps with a negative
     offset (2026-03-29T00:00:01.123-05:00). Appending 'Z' to that string makes
     an invalid instant, so both bounds were dropped and every row passed. */
  test('date bounds are applied to ISO timestamps with a negative offset', async () => {
    const base = await post('/api/filter', { filePath: NEGATIVE_OFFSET_LOG, filters: {} });
    expect(base.body.summary.totalErrors).toBe(2);
    expect(base.body.summary.totalWarnings).toBe(1);

    const future = await post('/api/filter', {
      filePath: NEGATIVE_OFFSET_LOG,
      filters: { startDate: '2030-01-01T00:00:00.000Z' }
    });
    expect(future.body.success).toBe(true);
    expect(future.body.summary.totalErrors).toBe(0);
    expect(future.body.summary.totalWarnings).toBe(0);
    expect(future.body.results).toEqual([]);

    const past = await post('/api/filter', {
      filePath: NEGATIVE_OFFSET_LOG,
      filters: { endDate: '2020-01-01T00:00:00.000Z' }
    });
    expect(past.body.success).toBe(true);
    expect(past.body.summary.totalErrors).toBe(0);
    expect(past.body.results).toEqual([]);
  });

  test('a bound written in the log\'s own negative offset keeps the right rows', async () => {
    /* 00:00:01-05:00 == 05:00:01Z. Only the 04:00:03.789Z (-04:00) line is
       earlier, so a naive local/UTC reading of the bound keeps all three. */
    const res = await post('/api/filter', {
      filePath: NEGATIVE_OFFSET_LOG,
      filters: { endDate: '2026-03-29T00:00:01-05:00' }
    });

    expect(res.body.success).toBe(true);
    expect(res.body.summary.totalErrors).toBe(1);
    expect(res.body.summary.totalWarnings).toBe(0);
  });
});

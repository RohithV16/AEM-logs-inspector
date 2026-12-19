const path = require('path');
const express = require('express');

const createFilterRouter = require('../../src/routes/filter');
const createEventsRouter = require('../../src/routes/events');
const createMultiErrorRouter = require('../../src/routes/multiError');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ACCESS = path.join(FIXTURES, 'zero_timebound_access.log');
const OTHER_ACCESS = path.join(FIXTURES, 'numeric_filter_access.log');
const CDN = path.join(FIXTURES, 'zero_ttfb_bounds_cdn.log');

/*
 * LOG-TYPES.md §6 publishes `maxTime`/`maxResponseTime` and the CDN TTFB bounds
 * as numeric predicates. The single-file filters guarded them with
 * `if (targetMaxTime && …)`, so a *parsable* bound of 0 was read as "no bound":
 * `maxTime: 0` returned the 1200 ms row with success:true, while the batch
 * matcher — which tests presence, not truthiness — returned only the 0 ms row.
 * Same filter, two verdicts. 0 ms is a real latency (a cache hit can be
 * instantaneous), so presence has to decide, not truthiness.
 */
describe('a zero-valued numeric bound is a bound, not an absent filter', () => {
  let server;
  let baseUrl;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api', createFilterRouter());
    app.use('/api', createEventsRouter());
    app.use('/api', createMultiErrorRouter());

    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(() => done());
  });

  async function post(endpoint, payload) {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return response.json();
  }

  test('the single-file summary applies maxTime 0 to a request log', async () => {
    const all = await post('/api/filter', { filePath: ACCESS, filters: {} });
    expect(all.success).toBe(true);
    expect(all.summary.totalRequests).toBe(2);

    const zero = await post('/api/filter', { filePath: ACCESS, filters: { maxTime: 0 } });
    expect(zero.success).toBe(true);
    expect(zero.summary.totalRequests).toBe(1);
    expect(zero.statuses).toEqual({ 200: 1 });

    const alias = await post('/api/filter', { filePath: ACCESS, filters: { maxResponseTime: '0' } });
    expect(alias.success).toBe(true);
    expect(alias.summary.totalRequests).toBe(1);
  });

  test('the single-file page applies maxTime 0 to a request log', async () => {
    const zero = await post('/api/raw-events', { filePath: ACCESS, maxTime: 0 });
    expect(zero.success).toBe(true);
    expect(zero.total).toBe(1);
    expect(zero.events).toHaveLength(1);
    expect(zero.events[0].url).toBe('/content/instant.html');
  });

  test('the batch endpoints agree with the single-file verdict at zero', async () => {
    const input = [ACCESS, OTHER_ACCESS];

    const summary = await post('/api/filter/batch', { input, filters: { maxTime: 0 } });
    expect(summary.success).toBe(true);
    expect(summary.summary.totalEvents).toBe(1);

    const page = await post('/api/raw-events/batch', { input, filters: { maxTime: 0 } });
    expect(page.success).toBe(true);
    expect(page.total).toBe(1);
  });

  test('a zero CDN TTFB bound is applied by both the summary and the page', async () => {
    const all = await post('/api/filter', { filePath: CDN, filters: {} });
    expect(all.summary.totalRequests).toBe(2);

    const summary = await post('/api/filter', { filePath: CDN, filters: { maxTtfb: 0 } });
    expect(summary.success).toBe(true);
    expect(summary.summary.totalRequests).toBe(1);

    const page = await post('/api/raw-events', { filePath: CDN, maxTtfb: 0 });
    expect(page.success).toBe(true);
    expect(page.total).toBe(1);
    expect(page.events[0].url).toBe('/instant.html');
  });

  test('a positive bound still filters exactly as before', async () => {
    const slow = await post('/api/filter', { filePath: ACCESS, filters: { minTime: 1000 } });
    expect(slow.summary.totalRequests).toBe(1);
    const fast = await post('/api/filter', { filePath: ACCESS, filters: { maxTime: 1 } });
    expect(fast.summary.totalRequests).toBe(1);
  });
});

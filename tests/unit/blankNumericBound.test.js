const path = require('path');
const express = require('express');

const createFilterRouter = require('../../src/routes/filter');
const createEventsRouter = require('../../src/routes/events');
const createMultiErrorRouter = require('../../src/routes/multiError');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ACCESS = path.join(FIXTURES, 'zero_timebound_access.log');
const OTHER_ACCESS = path.join(FIXTURES, 'numeric_filter_access.log');
const CDN = path.join(FIXTURES, 'zero_ttfb_bounds_cdn.log');
const OTHER_CDN = path.join(FIXTURES, 'cdn_2026-03-29.log');

/*
 * LOG-TYPES.md §6 publishes maxTime/maxResponseTime and the CDN min/maxTtfb
 * bounds as numeric predicates. A blank spelling is "no bound": the route
 * validator (utils/filters.isParsableNumber) trims and accepts it, and the
 * single-file filters read the bound through toNumericBound. The batch matcher
 * tested `!== ''`, so a spaces-only value survived to Number() as 0 and the
 * batch answered only the 0 ms rows while /api/filter answered the whole file.
 */
describe('a blank numeric bound means "no bound" on the single-file and batch routes alike', () => {
  let app;
  let server;
  let baseUrl;

  beforeAll((done) => {
    app = express();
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

  test('a spaces-only maxTime does not filter the batch request the single-file summary keeps', async () => {
    const single = await post('/api/filter', { filePath: ACCESS, filters: { maxTime: '  ' } });
    expect(single.success).toBe(true);
    expect(single.summary.totalRequests).toBe(2);

    const summary = await post('/api/filter/batch', {
      input: [ACCESS, OTHER_ACCESS],
      filters: { maxTime: '  ' }
    });
    expect(summary.success).toBe(true);
    expect(summary.summary.totalRequests).toBe(4);

    const page = await post('/api/raw-events/batch', {
      input: [ACCESS, OTHER_ACCESS],
      maxTime: '  '
    });
    expect(page.success).toBe(true);
    expect(page.total).toBe(4);
  });

  test('the maxResponseTime alias is blank the same way', async () => {
    const summary = await post('/api/filter/batch', {
      input: [ACCESS, OTHER_ACCESS],
      filters: { maxResponseTime: '  ' }
    });
    expect(summary.summary.totalRequests).toBe(4);
  });

  test('a spaces-only CDN TTFB bound keeps every row on both paths', async () => {
    const single = await post('/api/filter', { filePath: CDN, filters: { maxTtfb: '  ' } });
    expect(single.success).toBe(true);
    expect(single.summary.totalRequests).toBe(2);

    const summary = await post('/api/filter/batch', {
      input: [CDN, OTHER_CDN],
      filters: { maxTtfb: '  ' }
    });
    expect(summary.success).toBe(true);
    expect(summary.summary.totalRequests).toBe(4);
  });

  test('a real bound of zero still filters on both paths', async () => {
    const single = await post('/api/filter', { filePath: ACCESS, filters: { maxTime: 0 } });
    expect(single.summary.totalRequests).toBe(1);

    const summary = await post('/api/filter/batch', {
      input: [ACCESS, OTHER_ACCESS],
      filters: { maxTime: 0 }
    });
    expect(summary.summary.totalRequests).toBe(1);
  });
});

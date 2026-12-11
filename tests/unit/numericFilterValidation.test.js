const path = require('path');
const express = require('express');

const createFilterRouter = require('../../src/routes/filter');
const createEventsRouter = require('../../src/routes/events');
const createMultiErrorRouter = require('../../src/routes/multiError');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ACCESS = path.join(FIXTURES, 'numeric_filter_access.log');
const OTHER_ACCESS = path.join(FIXTURES, 'batch_nested_alias_access.log');

/*
 * LOG-TYPES.md §6 publishes `status`, `minTime`/`minResponseTime` and
 * `maxTime`/`maxResponseTime` as numeric predicates, and the routes already
 * reject a date bound they cannot parse ("a bound that cannot be parsed is
 * reported, not silently ignored"). A numeric predicate was not checked: the
 * single-file filters wrapped it in `if (targetStatus && …)`, so Number('5xx')
 * is NaN, the comparison never ran and the whole file came back with
 * success:true — while the batch matcher, which compares NaN against every
 * row, answered 0 rows. Same filter, two verdicts, neither of them the input's
 * fault being reported.
 */
describe('numeric filters that cannot be parsed are reported, not ignored', () => {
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

  test('the single-file summary reports an unparseable status instead of returning every row', async () => {
    const all = await post('/api/filter', { filePath: ACCESS, filters: {} });
    expect(all.success).toBe(true);
    expect(all.summary.totalRequests).toBe(2);

    const bad = await post('/api/filter', { filePath: ACCESS, filters: { status: '5xx' } });
    expect(bad.success).toBe(false);
    expect(bad.error).toBe('Invalid status code');
  });

  test('the single-file page reports an unparseable status', async () => {
    const bad = await post('/api/raw-events', { filePath: ACCESS, status: '5xx' });
    expect(bad.success).toBe(false);
    expect(bad.error).toBe('Invalid status code');
  });

  test('an unparseable response-time bound is reported like an unparseable date', async () => {
    const bad = await post('/api/filter', { filePath: ACCESS, filters: { minTime: 'fast' } });
    expect(bad.success).toBe(false);
    expect(bad.error).toBe('Invalid minimum response time');
  });

  test('the batch summary and page report the same unparseable status', async () => {
    const input = [ACCESS, OTHER_ACCESS];

    const summary = await post('/api/filter/batch', { input, filters: { status: '5xx' } });
    expect(summary.success).toBe(false);
    expect(summary.error).toBe('Invalid status code');

    const page = await post('/api/raw-events/batch', { input, status: '5xx' });
    expect(page.success).toBe(false);
    expect(page.error).toBe('Invalid status code');
  });

  test('the alias spelling inside `filters` is validated too', async () => {
    const bad = await post('/api/filter/batch', {
      input: [ACCESS, OTHER_ACCESS],
      filters: { httpStatus: '5xx' }
    });
    expect(bad.success).toBe(false);
    expect(bad.error).toBe('Invalid status code');
  });

  test('numeric filters still filter', async () => {
    const status = await post('/api/filter', { filePath: ACCESS, filters: { status: '503' } });
    expect(status.success).toBe(true);
    expect(status.summary.totalRequests).toBe(1);

    const numeric = await post('/api/filter', { filePath: ACCESS, filters: { status: 200 } });
    expect(numeric.summary.totalRequests).toBe(1);

    const slow = await post('/api/filter', { filePath: ACCESS, filters: { minTime: '1000' } });
    expect(slow.summary.totalRequests).toBe(1);

    const batch = await post('/api/filter/batch', {
      input: [ACCESS, OTHER_ACCESS],
      filters: { minTime: '1000' }
    });
    expect(batch.success).toBe(true);
    expect(batch.summary.totalEvents).toBe(1);
  });
});

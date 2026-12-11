const path = require('path');
const express = require('express');
const createMultiErrorRouter = require('../../src/routes/multiError');
const createExportRouter = require('../../src/routes/export');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const INPUT = [
  path.join(FIXTURES, 'author_aemerror.log'),
  path.join(FIXTURES, 'publish_httpdaccess.log')
];

/* Every batch matcher turned an unparseable bound into "no bound" (parseTimestampAsUtc
   -> null), so a typo in from/startDate returned the whole bundle with success:true.
   /api/filter and /api/raw-events already report the bad bound; the batch routes and
   the batch export read the same vocabulary and must fail the same way
   (LOG-TYPES.md: "A bound that cannot be parsed is reported, not silently ignored"). */
describe('batch routes report an unparseable date bound', () => {
  let server;
  let baseUrl;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api', createMultiErrorRouter());
    app.use('/api', createExportRouter());
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  async function post(route, body) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return response.json();
  }

  test.each([
    ['/api/raw-events/batch', { input: INPUT, from: 'not-a-date' }, 'Invalid from date'],
    ['/api/filter/batch', { input: INPUT, filters: { from: 'not-a-date' } }, 'Invalid from date'],
    ['/api/analyze/batch', { input: INPUT, filters: { startDate: 'not-a-date' } }, 'Invalid start date'],
    ['/api/analyze/multi-error', { input: INPUT, endDate: 'not-a-date' }, 'Invalid end date'],
    ['/api/raw-events/multi-error', { input: INPUT, filters: { to: 'not-a-date' } }, 'Invalid to date']
  ])('%s refuses %j', async (route, body, message) => {
    const result = await post(route, body);
    expect(result.success).toBe(false);
    expect(result.error).toBe(message);
  });

  test('the batch export refuses the same bound instead of exporting every row', async () => {
    const result = await post('/api/export/json', {
      mode: 'batch',
      input: INPUT,
      filters: { from: 'not-a-date' }
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Invalid from date');
  });

  test('a parseable bound still filters instead of failing', async () => {
    const result = await post('/api/raw-events/batch', {
      input: INPUT,
      from: '2026-01-01T00:00:00Z'
    });
    expect(result.success).toBe(true);
    expect(result.total).toBeGreaterThan(0);
  });
});

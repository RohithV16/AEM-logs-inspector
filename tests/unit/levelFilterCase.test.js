const path = require('path');
const express = require('express');

const createFilterRouter = require('../../src/routes/filter');
const createEventsRouter = require('../../src/routes/events');
const createMultiErrorRouter = require('../../src/routes/multiError');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ERROR_LOG = path.join(FIXTURES, 'author_aemerror.log');
const OTHER_ERROR_LOG = path.join(FIXTURES, 'aemerror_iso_offset.log');

/*
 * `level` is one filter vocabulary (LOG-TYPES.md §6) and its own `levelCounts`
 * advertises an ALL bucket. The batch matcher normalises the value
 * (trim().toUpperCase(), ALL = no filter); the single-file predicate compared
 * the raw string, so `level: "all"` — the spelling a query string usually
 * carries — selected nothing and the file came back empty with success:true,
 * while the batch answered every row. Same request, two verdicts.
 */
describe('the level filter reads the same on the single-file and batch routes', () => {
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

  test('level "all" means no filter on the single-file page, like the batch', async () => {
    const page = await post('/api/raw-events', { filePath: ERROR_LOG, level: 'all' });
    expect(page.success).toBe(true);
    expect(page.total).toBe(2);

    const batch = await post('/api/raw-events/batch', {
      input: [ERROR_LOG, OTHER_ERROR_LOG],
      level: 'all'
    });
    expect(batch.total).toBe(5);
  });

  test('a lowercase level selects the rows the batch selects', async () => {
    const page = await post('/api/raw-events', { filePath: ERROR_LOG, level: 'error' });
    expect(page.total).toBe(1);

    const filtered = await post('/api/filter', { filePath: ERROR_LOG, filters: { level: 'error' } });
    expect(filtered.success).toBe(true);
    expect(filtered.summary.totalErrors).toBe(1);
    expect(filtered.summary.totalWarnings).toBe(0);
  });

  test('an uppercase level still selects exactly that level', async () => {
    const page = await post('/api/raw-events', { filePath: ERROR_LOG, level: 'WARN' });
    expect(page.total).toBe(1);
    const rows = page.events || [];
    expect(rows.every(row => row.level === 'WARN')).toBe(true);
  });
});

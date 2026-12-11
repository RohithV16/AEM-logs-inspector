const path = require('path');
const express = require('express');
const createMultiErrorRouter = require('../../src/routes/multiError');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const INPUT = [
  path.join(FIXTURES, 'cdn_2026-03-29.log'),
  path.join(FIXTURES, 'batch_cache_alias_cdn.log')
];

/*
 * LOG-TYPES.md §6 publishes one filter vocabulary: `cache`/`cacheStatus` are
 * aliases, and the batch payload advertises the chips under `cacheStatuses`.
 * /api/filter and /api/raw-events filled the canonical `cache` from the alias;
 * buildBatchFiltersFromBody only forwarded `cache`, so `/api/filter/batch`,
 * `/api/raw-events/batch` and the export returned every row with success:true
 * for a `cacheStatus` selection while the single-file endpoints filtered.
 */
describe('batch routes honour the cacheStatus alias of cache', () => {
  let server;
  let baseUrl;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api', createMultiErrorRouter());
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

  test('raw-events/batch: cacheStatus selects the same rows as cache', async () => {
    const baseline = await post('/api/raw-events/batch', { input: INPUT, perPage: 100 });
    expect(baseline.success).toBe(true);
    expect(baseline.total).toBe(4);

    const viaCache = await post('/api/raw-events/batch', { input: INPUT, perPage: 100, cache: 'MISS' });
    const viaCacheStatus = await post('/api/raw-events/batch', { input: INPUT, perPage: 100, cacheStatus: 'MISS' });

    expect(viaCache.total).toBe(2);
    expect(viaCacheStatus).toEqual(viaCache);
    expect(viaCacheStatus.events.every((event) => event.cache === 'MISS')).toBe(true);
  });

  test('filter/batch: cacheStatus selects the same rows as cache', async () => {
    const viaCache = await post('/api/filter/batch', { input: INPUT, cache: 'HIT' });
    const viaCacheStatus = await post('/api/filter/batch', { input: INPUT, cacheStatus: 'HIT' });

    expect(viaCache.summary.totalEvents).toBe(2);
    expect(viaCacheStatus).toEqual(viaCache);
  });
});

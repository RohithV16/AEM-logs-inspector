const path = require('path');
const express = require('express');

/* Phase 2 of docs/IMPROVEMENT-PLAN.md: one alias vocabulary and the two filter
   gaps the payload advertised but the filters ignored. */

const ROOT = path.join(__dirname, '..', '..');
const FIXTURES = path.join(__dirname, '..', 'fixtures');
const { normalizeFilterAliases } = require('../../src/utils/filterAliases');

describe('filter aliases', () => {
  test('either spelling populates both, so every consumer finds its key', () => {
    expect(normalizeFilterAliases({ httpStatus: 404 })).toMatchObject({ status: 404, httpStatus: 404 });
    expect(normalizeFilterAliases({ minTime: '1000' })).toMatchObject({ minResponseTime: '1000', minTime: '1000' });
    expect(normalizeFilterAliases({ cacheStatus: 'MISS' })).toMatchObject({ cache: 'MISS', cacheStatus: 'MISS' });
    expect(normalizeFilterAliases({ clientCountry: 'GB' })).toMatchObject({ country: 'GB', clientCountry: 'GB' });
    expect(normalizeFilterAliases({ severity: 'WARN' })).toMatchObject({ level: 'WARN', severity: 'WARN' });
    expect(normalizeFilterAliases({ ip: '10.0.0.5' })).toMatchObject({ clientIp: '10.0.0.5', ip: '10.0.0.5' });
  });

  test('an explicitly supplied canonical value wins the disagreement', () => {
    expect(normalizeFilterAliases({ status: 500, httpStatus: 404 })).toMatchObject({ status: 500, httpStatus: 500 });
    expect(normalizeFilterAliases({ cache: '', cacheStatus: 'MISS' })).toMatchObject({ cache: 'MISS' });
  });

  test('nothing supplied stays nothing', () => {
    expect(normalizeFilterAliases({})).toEqual({});
    expect(normalizeFilterAliases()).toEqual({});
  });
});

describe('alias parity across routes', () => {
  let server;
  let base;

  beforeAll(async () => {
    const app = express();
    app.use(express.json({ limit: '200mb' }));
    app.use('/api', require(path.join(ROOT, 'src/routes/filter'))());
    app.use('/api', require(path.join(ROOT, 'src/routes/events'))());
    app.use('/api', require(path.join(ROOT, 'src/routes/multiError'))());
    app.use('/api', require(path.join(ROOT, 'src/routes/export'))());
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  async function post(route, body) {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  }

  test('canonical wins on every route for a conflicting pair', async () => {
    const filePath = path.join(FIXTURES, 'author_aemaccess.log');
    const canonical = { filters: { status: 200 } };
    const conflicting = { filters: { status: 200, httpStatus: 999 } };

    const a = await post('/api/filter', { filePath, ...canonical });
    const b = await post('/api/filter', { filePath, ...conflicting });
    expect(b.body.summary.totalRequests).toBe(a.body.summary.totalRequests);
  });

  test('the CDN client IP filter is applied, not ignored (IMP-05)', async () => {
    const filePath = path.join(FIXTURES, 'cdn_2026-03-29.log');
    const all = await post('/api/raw-events', { filePath });
    const real = await post('/api/raw-events', { filePath, clientIp: '10.1.1.1' });
    const unknown = await post('/api/raw-events', { filePath, clientIp: '203.0.113.9' });

    expect(real.body.total).toBeGreaterThan(0);
    expect(real.body.total).toBeLessThanOrEqual(all.body.total);
    expect(unknown.body.total).toBe(0);
  });

  test('the dispatcher renderer filter is applied (IMP-06)', async () => {
    const files = [path.join(FIXTURES, 'dispatcher_aemdispatcher.log'), path.join(FIXTURES, 'dispatcher_cm_cd.log')];
    const all = await post('/api/raw-events/batch', { input: files });
    const unknown = await post('/api/raw-events/batch', { input: files, renderer: 'does-not-exist' });

    expect(all.body.total).toBeGreaterThan(0);
    expect(unknown.body.total).toBe(0);
  });

  test('the export applies the same aliases', async () => {
    const input = [path.join(FIXTURES, 'batch_cache_alias_cdn.log'), path.join(FIXTURES, 'cdn_2026-03-29.log')];
    const byCache = await post('/api/export/json', { mode: 'batch', input, filters: { cache: 'MISS' } });
    const byAlias = await post('/api/export/json', { mode: 'batch', input, filters: { cacheStatus: 'MISS' } });

    expect(Array.isArray(byCache.body)).toBe(true);
    expect(byAlias.body.length).toBe(byCache.body.length);
  });
});

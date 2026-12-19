const path = require('path');
const express = require('express');
const createMultiErrorRouter = require('../../src/routes/multiError');
const createExportRouter = require('../../src/routes/export');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const DISPATCHER = [
  path.join(FIXTURES, 'dispatcher_aemdispatcher.log'),
  path.join(FIXTURES, 'dispatcher_cm_cd.log')
];
const ACCESS = [
  path.join(FIXTURES, 'author_aemaccess.log'),
  path.join(FIXTURES, 'access_offset_aemaccess.log')
];

/*
 * LOG-TYPES.md §6 publishes one filter vocabulary for the batch routes, and the
 * batch payload advertises `farms`/`filterActions`/`clientIps` as chips. The
 * matcher reads `farm`, `filterAction` and `clientIp`, and /api/raw-events takes
 * them from the top level of the request, but buildBatchFiltersFromBody never
 * destructured them: a top-level selection reached the matcher empty and every
 * row came back with success:true, while the same filter inside `filters` (or on
 * the single-file route) filtered. The export had the same hole.
 */
describe('batch routes honour farm / filterAction / clientIp from the body', () => {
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
    return response;
  }

  async function postJson(route, body) {
    return (await post(route, body)).json();
  }

  async function csvRows(body) {
    const text = await (await post('/api/export/csv', body)).text();
    return text.trim().split('\n').length - 1;
  }

  test('filter/batch: a top-level farm selects the same rows as filters.farm', async () => {
    const baseline = await postJson('/api/filter/batch', { input: DISPATCHER });
    expect(baseline.success).toBe(true);
    expect(baseline.summary.totalEvents).toBe(9);

    const nested = await postJson('/api/filter/batch', { input: DISPATCHER, filters: { farm: 'publishfarm' } });
    const topLevel = await postJson('/api/filter/batch', { input: DISPATCHER, farm: 'publishfarm' });

    expect(nested.summary.totalEvents).toBe(6);
    expect(topLevel.summary.totalEvents).toBe(nested.summary.totalEvents);
  });

  test('filter/batch: a top-level filterAction selects the same rows as filters.filterAction', async () => {
    const nested = await postJson('/api/filter/batch', { input: DISPATCHER, filters: { filterAction: 'ALLOW' } });
    const topLevel = await postJson('/api/filter/batch', { input: DISPATCHER, filterAction: 'ALLOW' });

    expect(nested.summary.totalEvents).toBe(1);
    expect(topLevel.summary.totalEvents).toBe(nested.summary.totalEvents);
  });

  test('raw-events/batch: a top-level clientIp selects the same rows as filters.clientIp', async () => {
    const baseline = await postJson('/api/raw-events/batch', { input: ACCESS, perPage: 100 });
    expect(baseline.total).toBe(5);

    const nested = await postJson('/api/raw-events/batch', { input: ACCESS, filters: { clientIp: '10.0.0.5' }, perPage: 100 });
    const topLevel = await postJson('/api/raw-events/batch', { input: ACCESS, clientIp: '10.0.0.5', perPage: 100 });

    expect(nested.total).toBe(1);
    expect(topLevel.total).toBe(nested.total);
    expect(topLevel.events.every((event) => event.clientIp === '10.0.0.5')).toBe(true);
  });

  test('export/csv: a top-level farm filters the exported rows like filters.farm', async () => {
    expect(await csvRows({ mode: 'batch', input: DISPATCHER })).toBe(9);
    expect(await csvRows({ mode: 'batch', input: DISPATCHER, filters: { farm: 'publishfarm' } })).toBe(6);
    expect(await csvRows({ mode: 'batch', input: DISPATCHER, farm: 'publishfarm' })).toBe(6);
  });
});

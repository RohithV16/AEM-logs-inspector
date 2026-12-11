const path = require('path');
const express = require('express');
const createMultiErrorRouter = require('../../src/routes/multiError');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const DISPATCHER = [
  path.join(FIXTURES, 'dispatcher_aemdispatcher.log'),
  path.join(FIXTURES, 'dispatcher_cm_cd.log')
];
const HTTPD_ERROR = [
  path.join(FIXTURES, 'dispatcher_httpderror.log'),
  path.join(FIXTURES, 'apache_error.log')
];
const MIXED = [
  path.join(FIXTURES, 'dispatcher_aemdispatcher.log'),
  path.join(FIXTURES, 'dispatcher_httpderror.log'),
  path.join(FIXTURES, 'author_aemaccess.log'),
  path.join(FIXTURES, 'cdn_2026-03-29.log')
];

/*
 * LOG-TYPES.md §6 documents the per-type batch buckets: dispatcher publishes
 * farms/renderers/filterActions/cacheStatuses/levels, httpderror publishes
 * modules/errorCodes/clientIps/levels. /api/analyze/batch returned them, but
 * /api/filter/batch built its filterOptions from collectTypeStats(), which only
 * counted dispatcher/httpderror records towards totalErrors/totalWarnings and
 * never touched those buckets. The filtered view therefore advertised every
 * chip list empty for the exact rows it had just counted, while the matcher
 * honours the same values (farm/ALLOW filtered 6 of 9 dispatcher rows).
 */
describe('batch filterOptions publish the buckets the matcher honours', () => {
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

  async function postJson(route, body) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return response.json();
  }

  test('a dispatcher batch publishes farms, renderers, filterActions, cacheStatuses and levels', async () => {
    const filtered = await postJson('/api/filter/batch', { input: DISPATCHER });
    expect(filtered.summary.totalEvents).toBe(9);

    const options = filtered.filterOptions;
    expect(options.farms).toEqual(['publishfarm']);
    expect(options.renderers).toEqual(['0']);
    expect(options.filterActions).toEqual(['ALLOW', 'BLOCK']);
    expect(options.cacheStatuses).toEqual(['HIT']);
    expect(options.levels).toEqual(['ERROR', 'INFO']);
  });

  test('an httpderror batch publishes modules, errorCodes, clientIps and levels', async () => {
    const filtered = await postJson('/api/filter/batch', { input: HTTPD_ERROR });
    expect(filtered.summary.totalEvents).toBe(4);

    const options = filtered.filterOptions;
    expect(options.modules).toEqual(['core', 'mpm_worker', 'proxy']);
    expect(options.errorCodes).toEqual(['AH00094', 'AH00292', 'AH00898']);
    expect(options.clientIps).toEqual(['10.0.0.9']);
    expect(options.levels).toEqual(['error', 'notice']);
  });

  test('a mixed batch publishes the dispatcher and httpderror buckets under their type', async () => {
    const filtered = await postJson('/api/filter/batch', { input: MIXED });
    const options = filtered.filterOptions;

    expect(options.dispatcher.farms).toEqual(['publishfarm']);
    expect(options.dispatcher.filterActions).toEqual(['ALLOW', 'BLOCK']);
    expect(options.httpderror.modules).toEqual(['mpm_worker', 'proxy']);
    expect(options.httpderror.errorCodes).toEqual(['AH00292', 'AH00898']);
  });

  /*
   * Publishing the bucket is only half the contract: the chips the payload
   * advertises are the values the matcher must accept. modules/errorCodes are
   * built by collectTypeStats() (5ff623a), and the dashboard populates
   * httpdModuleFilter/httpdErrorCodeFilter from them for a batch, but
   * buildBatchEventMatcher() had no branch for either key (nor for the
   * dashboard's `code` alias), so any selection returned every row with
   * success:true while /api/raw-events filtered on the same values.
   */
  test('the httpderror module/errorCode chips filter the batch like the single-file view', async () => {
    const byModule = await postJson('/api/filter/batch', { input: HTTPD_ERROR, filters: { module: 'proxy' } });
    expect(byModule.summary.totalEvents).toBe(2);

    const byModuleTopLevel = await postJson('/api/filter/batch', { input: HTTPD_ERROR, module: 'proxy' });
    expect(byModuleTopLevel.summary.totalEvents).toBe(2);

    const byModuleCase = await postJson('/api/filter/batch', { input: HTTPD_ERROR, module: 'MPM_WORKER' });
    expect(byModuleCase.summary.totalEvents).toBe(1);

    const byCode = await postJson('/api/filter/batch', { input: HTTPD_ERROR, filters: { errorCode: 'AH00898' } });
    expect(byCode.summary.totalEvents).toBe(2);

    // The dashboard sends errorCode and its `code` alias together; either alone
    // must select the same rows.
    const byCodeAlias = await postJson('/api/filter/batch', { input: HTTPD_ERROR, code: 'ah00094' });
    expect(byCodeAlias.summary.totalEvents).toBe(1);

    const byCodeTopLevel = await postJson('/api/raw-events/batch', { input: HTTPD_ERROR, errorCode: 'AH00292' });
    expect(byCodeTopLevel.total).toBe(1);
  });

  test('the filtered summary offers the same chips as analyze/batch for the same input', async () => {
    const analyzed = await postJson('/api/analyze/batch', { input: DISPATCHER });
    const filtered = await postJson('/api/filter/batch', { input: DISPATCHER });

    expect(filtered.filterOptions.farms).toEqual(analyzed.filterOptions.farms);
    expect(filtered.filterOptions.filterActions).toEqual(analyzed.filterOptions.filterActions);
    expect(filtered.filterOptions.cacheStatuses).toEqual(analyzed.filterOptions.cacheStatuses);
  });
});

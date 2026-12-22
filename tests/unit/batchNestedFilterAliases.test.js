const path = require('path');

const {
  analyzeLogBatchFilters,
  getLogBatchPage,
  buildBatchFiltersFromBody
} = require('../../src/services/multiErrorAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ACCESS = path.join(FIXTURES, 'batch_nested_alias_access.log');
const CDN = path.join(FIXTURES, 'cdn_2026-03-29.log');

/*
 * LOG-TYPES.md §6 publishes one filter vocabulary: `status`/`httpStatus` and
 * `country`/`clientCountry` are aliases, and the dashboard may send them either
 * at the top level or inside `filters`. /api/filter normalises the aliases
 * inside `filters`; the batch routes only did so for the top-level spelling, so
 * a nested alias was dropped and every row came back with success:true.
 */
describe('batch routes honour filter aliases nested under `filters`', () => {
  const input = [ACCESS, CDN];

  test('filters.httpStatus is the alias of filters.status', async () => {
    const canonical = await analyzeLogBatchFilters(input, buildBatchFiltersFromBody({ filters: { status: 500 } }));
    expect(canonical.summary.totalEvents).toBe(1);

    const alias = await analyzeLogBatchFilters(input, buildBatchFiltersFromBody({ filters: { httpStatus: 500 } }));
    expect(alias.summary.totalEvents).toBe(1);
    expect(alias.summary.totalRequests).toBe(1);
  });

  test('a blank canonical key inside `filters` falls back to its alias', async () => {
    const alias = buildBatchFiltersFromBody({ filters: { status: '', httpStatus: 500 } });
    const result = await analyzeLogBatchFilters(input, alias);
    expect(result.summary.totalEvents).toBe(1);
  });

  test("an invalid alias is ignored when the valid canonical filter is supplied", () => {
    const filters = buildBatchFiltersFromBody({ filters: { status: 200, httpStatus: 'invalid' } });
    expect(filters.status).toBe(200);
    expect(filters.httpStatus).toBe(200);
  });

  test('an invalid filter still fails when no valid canonical value exists', () => {
    expect(() => buildBatchFiltersFromBody({ filters: { httpStatus: 'invalid' } })).toThrow('Invalid status code');
  });

  test('filters.clientCountry is the alias of filters.country', async () => {
    const canonical = await analyzeLogBatchFilters(input, buildBatchFiltersFromBody({ filters: { country: 'GB' } }));
    expect(canonical.summary.totalEvents).toBe(1);

    const alias = await analyzeLogBatchFilters(input, buildBatchFiltersFromBody({ filters: { clientCountry: 'GB' } }));
    expect(alias.summary.totalEvents).toBe(1);
    expect(alias.events || alias.summary.totalEvents).toBeTruthy();
  });

  test('the page route (raw-events/batch) applies the same nested aliases', async () => {
    const viaStatus = await getLogBatchPage(input, { filters: { httpStatus: 500 } });
    expect(viaStatus.total).toBe(1);
    expect(viaStatus.events[0].status).toBe(500);

    const viaCountry = await getLogBatchPage(input, { filters: { clientCountry: 'GB' } });
    expect(viaCountry.total).toBe(1);
  });
});

const path = require('path');
const { collectBatchEvents } = require('../../src/services/batchAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const HTTPD = path.join(FIXTURES, 'httpd_error_search_fields.log');

/* /api/raw-events searches an httpderror line's `errorCode` (and the raw line,
   which carries the `[module:level]` tag), but the batch search text was built
   from a fixed field list that omitted both. A batch search for a code the
   table displays returned no rows with success:true, and the CSV export was
   header-only, while the single-file view returned the same row. */
describe('batch free-text search reads the httpd error content', () => {
  test('searching an error code selects the row that carries it', async () => {
    const rows = await collectBatchEvents([HTTPD], { search: 'AH00898' });
    expect(rows).toHaveLength(1);
    expect(rows[0].errorCode).toBe('AH00898');
  });

  test('searching a module selects that module\'s rows, case-insensitively', async () => {
    const rows = await collectBatchEvents([HTTPD], { search: 'MPM_WORKER' });
    expect(rows).toHaveLength(1);
    expect(rows[0].module).toBe('mpm_worker');
  });

  test('the message is still searched', async () => {
    const rows = await collectBatchEvents([HTTPD], { search: 'resuming normal operations' });
    expect(rows).toHaveLength(1);
  });
});

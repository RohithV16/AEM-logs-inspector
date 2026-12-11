const path = require('path');
const { extractPage } = require('../../src/services/errorLogService');
const { collectBatchEvents } = require('../../src/services/batchAnalysisService');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'author_aemerror.log');

/* The error row header renders `timestamp` and the row's instance chip / JSON
   pane renders the Cloud Manager instance id (`instanceId`, which the batch
   event calls `pod`), and buildSearchText searches both. buildEntryFilter
   searched message/logger/threadName/stackTrace only, so a date fragment or an
   instance id selected the rows in the batch table and the CSV and returned
   none from /api/raw-events with success:true. */
describe('error free-text search reads the fields the row displays', () => {
  test('a date fragment of the displayed timestamp is searchable', async () => {
    const single = await extractPage(FIXTURE, { search: '2026' }, 1, 50);
    const batch = await collectBatchEvents([FIXTURE], { search: '2026' }, 100);
    expect(single.total).toBe(2);
    expect(single.total).toBe(batch.length);
  });

  test('the instance id (batch `pod`) is searchable', async () => {
    const single = await extractPage(FIXTURE, { search: '6slp7' }, 1, 50);
    const batch = await collectBatchEvents([FIXTURE], { search: '6slp7' }, 100);
    expect(single.total).toBe(2);
    expect(single.total).toBe(batch.length);
  });

  test('search stays a regex over the same text', async () => {
    expect((await extractPage(FIXTURE, { search: '05\\.04\\.2026' }, 1, 50)).total).toBe(2);
    expect((await extractPage(FIXTURE, { search: '05\\.04\\.2026 00:00:0[01]' }, 1, 50)).total).toBe(2);
  });

  test('a term no field contains returns nothing', async () => {
    expect((await extractPage(FIXTURE, { search: 'zzzz' }, 1, 50)).total).toBe(0);
  });
});

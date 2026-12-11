const path = require('path');
const { countAndExtractCDNEntries } = require('../../src/services/cdnLogService');
const { collectBatchEvents } = require('../../src/services/batchAnalysisService');

const CDN = path.join(__dirname, '..', 'fixtures', 'cdn_2026-03-29.log');

/* /api/raw-events and /api/filter hand `search` to buildCDNFilter, which never
   read it: every CDN search returned the whole file with success:true, while
   the batch matcher filtered the same rows through buildSearchText (url,
   method, status, cache, country, pop, client IP). */
describe('CDN free-text search filters the rows it is given', () => {
  test('a cache value selects only the matching row', async () => {
    const { total, entries } = await countAndExtractCDNEntries(CDN, { search: 'MISS' });
    expect(total).toBe(1);
    expect(entries[0].url).toBe('/missing.html');
  });

  test('a country and a content type are searchable', async () => {
    expect((await countAndExtractCDNEntries(CDN, { search: 'GB' })).total).toBe(1);
    expect((await countAndExtractCDNEntries(CDN, { search: 'text/html' })).total).toBe(1);
  });

  test('a term no row contains returns nothing', async () => {
    expect((await countAndExtractCDNEntries(CDN, { search: 'zzzz' })).total).toBe(0);
  });

  /* The CDN row header renders `evt.timestamp` (the JSON pane repeats it) and
     the batch matcher searches it, so a date fragment selected every batch row
     and no single-file row. */
  test('a date fragment of the displayed timestamp is searchable', async () => {
    const single = await countAndExtractCDNEntries(CDN, { search: '2026-03-29' });
    const batch = await collectBatchEvents([CDN], { search: '2026-03-29' });
    expect(single.total).toBe(2);
    expect(single.total).toBe(batch.length);
  });

  test('the single-file count agrees with the batch count for the same term', async () => {
    for (const term of ['HIT', '200', 'GB', 'text/html', 'content/page', 'zzzz']) {
      const single = await countAndExtractCDNEntries(CDN, { search: term });
      const batch = await collectBatchEvents([CDN], { search: term });
      expect({ term, total: single.total }).toEqual({ term, total: batch.length });
    }
  });
});

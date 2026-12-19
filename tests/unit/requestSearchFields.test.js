const path = require('path');
const { countAndExtractRequestEntries } = require('../../src/services/requestLogService');
const { collectBatchEvents } = require('../../src/services/batchAnalysisService');

const FIXTURE = path.join(__dirname, '..', 'fixtures', 'request_search_fields_access.log');
const EMPTY_REQUEST = path.join(__dirname, '..', 'fixtures', 'publish_httpdaccess_empty_request.log');

/* The request/access raw-events rows render method, status, client IP, pod and
   user agent (the JSON pane shows them, the header shows method/status/time),
   and the batch matcher searches all of them through buildSearchText. The
   single-file request filter compared the term with `entry.url` only, so a
   search for a pod, a client IP, a method or a status returned no rows with
   success:true while /api/raw-events/batch returned the same row. */
describe('request/access free-text search reads the fields the row displays', () => {
  test('a pod token selects the row that carries it', async () => {
    const { total, entries } = await countAndExtractRequestEntries(FIXTURE, { search: 'x2m4q' });
    expect(total).toBe(1);
    expect(entries[0].pod).toContain('x2m4q');
  });

  test('a client IP, a method and a status are searchable', async () => {
    const byIp = await countAndExtractRequestEntries(FIXTURE, { search: '10.0.0.6' });
    expect(byIp.total).toBe(1);
    expect(byIp.entries[0].url).toBe('/content/other.html');

    const byStatus = await countAndExtractRequestEntries(FIXTURE, { search: '404' });
    expect(byStatus.total).toBe(1);

    const byMethod = await countAndExtractRequestEntries(FIXTURE, { search: 'GET' });
    expect(byMethod.total).toBe(2);
  });

  test('the single-file count agrees with the batch count for the same term', async () => {
    for (const term of ['x2m4q', '10.0.0.6', '404', 'site.html']) {
      const single = await countAndExtractRequestEntries(FIXTURE, { search: term });
      const batch = await collectBatchEvents([FIXTURE], { search: term });
      expect({ term, total: single.total }).toEqual({ term, total: batch.length });
    }
  });

  test('a term no field contains returns nothing, including URL-less records', async () => {
    const { total } = await countAndExtractRequestEntries(EMPTY_REQUEST, { search: 'zzzz' });
    expect(total).toBe(0);
  });

  /* The row header renders `evt.timestamp` (and the JSON pane repeats it), and
     the batch matcher searches the normalized timestamp, so a date or time
     fragment matched every batch row and none of the single-file rows. */
  test('a date fragment of the displayed timestamp is searchable', async () => {
    const single = await countAndExtractRequestEntries(FIXTURE, { search: '2026-03-29' });
    const batch = await collectBatchEvents([FIXTURE], { search: '2026-03-29' });
    expect(single.total).toBe(3);
    expect(single.total).toBe(batch.length);
  });

  test('a URL search does not let the `-` request records slip through', async () => {
    const { total } = await countAndExtractRequestEntries(EMPTY_REQUEST, { search: 'site.html' });
    expect(total).toBe(1);
  });
});

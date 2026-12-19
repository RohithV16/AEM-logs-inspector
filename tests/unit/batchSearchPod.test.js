const path = require('path');
const { collectBatchEvents } = require('../../src/services/batchAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const REQUEST = path.join(FIXTURES, 'batch_search_pod_aemrequest.log');
const HTTPD = path.join(FIXTURES, 'httpd_error_search_fields.log');

/* A batch event carries `pod` (the Cloud Manager instance id), the batch table
   renders it in the row's JSON pane, and the summary publishes it as a Pod
   chip — the matcher has a `pod` branch too. The free-text search text,
   however, was built from a field list that already included the other
   identifiers (`clientIp`, `host`, `pop`, `requestId`) but not `pod`, so a
   search for a pod returned no rows with success:true while the single-file
   httpderror view matched the same row through its raw line. */
describe('batch free-text search reads the pod column', () => {
  test('searching a pod selects only that pod\'s rows', async () => {
    const rows = await collectBatchEvents([REQUEST], { search: 'x2m4q' });
    expect(rows).toHaveLength(1);
    expect(rows[0].pod).toContain('x2m4q');
  });

  test('an unfiltered batch still returns both pods', async () => {
    const rows = await collectBatchEvents([REQUEST], {});
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.pod)).size).toBe(2);
  });

  test('the single-file httpderror search matches the same pod text', async () => {
    const rows = await collectBatchEvents([HTTPD], { search: '5vckp' });
    expect(rows).toHaveLength(1);
    expect(rows[0].pod).toContain('5vckp');
  });
});

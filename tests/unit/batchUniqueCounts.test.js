const path = require('path');
const { analyzeBatch } = require('../../src/services/batchAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

describe('batch summary unique counts cover every error source', () => {
  test('an Apache httpd error log reports as many unique errors as it has errors', async () => {
    const result = await analyzeBatch([path.join(FIXTURES, 'dispatcher_httpderror.log')]);

    expect(result.summary.totalErrors).toBe(1);
    // The tracker incremented totalErrors but never added the message to the
    // unique set, so the summary read "1 error, 0 unique" — an impossible pair.
    expect(result.summary.uniqueErrors).toBe(1);
    expect(result.summary.uniqueErrors).toBe(result.mergedSummary.uniqueErrors);
  });

  test('a dispatcher log with an [E] record reports a unique error too', async () => {
    const result = await analyzeBatch([path.join(FIXTURES, 'dispatcher_aemdispatcher.log')]);

    expect(result.summary.totalErrors).toBe(1);
    expect(result.summary.uniqueErrors).toBe(1);
  });

  test('a mixed batch counts distinct messages across error and httpd error sources', async () => {
    const result = await analyzeBatch([
      path.join(FIXTURES, 'author_aemerror.log'),
      path.join(FIXTURES, 'dispatcher_httpderror.log')
    ]);

    expect(result.summary.totalErrors).toBe(2);
    expect(result.summary.uniqueErrors).toBe(2);
    expect(result.summary.uniqueErrors).toBe(result.mergedSummary.uniqueErrors);
  });
});

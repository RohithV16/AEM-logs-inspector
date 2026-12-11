const path = require('path');
const { analyzeBatch } = require('../../src/services/batchAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const FILES = [
  path.join(FIXTURES, 'author_aemerror.log'),
  path.join(FIXTURES, 'publish_httpdaccess.log'),
  path.join(FIXTURES, 'dispatcher_aemdispatcher.log'),
  path.join(FIXTURES, 'dispatcher_httpderror.log')
];

const sumByTypeEvents = (result) =>
  Object.values(result.summary.byType).reduce((total, bucket) => total + bucket.events, 0);

const sumSource = (result, key) =>
  result.sources.reduce((total, source) => total + Number(source.summary[key] || 0), 0);

/* The batch trackers ran before the event matcher, so every aggregate described
   the unfiltered file. An advanced rule that kept zero events produced
   `totalEvents: 0` next to `totalErrors: 2`, `totalWarnings: 1`, `totalRequests: 2`
   and per-source error counts — the dashboard rendered errors for a batch whose
   merged event list was empty. Aggregates must describe the rows that passed the
   filter. */
describe('batch summary reflects the applied filters', () => {
  test('an advanced rule that matches nothing leaves no phantom aggregates', async () => {
    const result = await analyzeBatch(FILES, {
      advancedRules: [{ field: 'message', operator: 'contains', value: 'zzz-no-such-text' }]
    });

    expect(result.summary.totalEvents).toBe(0);
    expect(result.summary.totalErrors).toBe(0);
    expect(result.summary.totalWarnings).toBe(0);
    expect(result.summary.totalRequests).toBe(0);
    expect(result.summary.uniqueErrors).toBe(0);
    expect(result.summary.uniqueWarnings).toBe(0);
    expect(sumByTypeEvents(result)).toBe(0);
    expect(result.correlation.summary.totalEvents).toBe(0);

    result.sources.forEach((source) => {
      expect(source.eventCount).toBe(0);
      expect(source.summary.totalErrors).toBe(0);
      expect(source.summary.totalWarnings).toBe(0);
      expect(source.summary.totalRequests).toBe(0);
    });
  });

  test('a rule that keeps a subset keeps every aggregate in step with it', async () => {
    const result = await analyzeBatch(FILES, {
      advancedRules: [{ field: 'logType', operator: 'equals', value: 'dispatcher' }]
    });

    expect(result.summary.totalEvents).toBeGreaterThan(0);
    expect(sumByTypeEvents(result)).toBe(result.summary.totalEvents);
    expect(result.summary.byType.access.events).toBe(0);
    expect(result.summary.byType.error.events).toBe(0);
    expect(result.summary.byType.httpderror.events).toBe(0);
    expect(result.summary.byType.dispatcher.events).toBe(result.summary.totalEvents);

    // Nothing outside the kept type may contribute to the totals. The dispatcher
    // file contributes one request record (its admission rows carry no request
    // line), and that must be the batch's totalRequests.
    expect(result.summary.totalRequests).toBe(1);
    expect(sumSource(result, 'totalEvents')).toBe(result.summary.totalEvents);
    expect(sumSource(result, 'totalErrors')).toBe(result.summary.totalErrors);
    expect(result.summary.totalErrors + result.summary.totalWarnings).toBeLessThanOrEqual(result.summary.totalEvents);
  });
});

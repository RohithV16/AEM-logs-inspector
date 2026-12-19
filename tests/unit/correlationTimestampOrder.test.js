const path = require('path');

const { analyzeBatch } = require('../../src/services/batchAnalysisService');
const { getTimestampValue, getHourBucket } = require('../../src/services/correlationService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

describe('merged correlation timeline across timestamp dialects', () => {
  test('the same wall clock resolves to the same instant in every dialect', () => {
    // The parser normalises request/access stamps to zone-less ISO; the
    // dispatcher and HTTPD parsers keep the Apache text form.
    const iso = getTimestampValue('2026-03-29T00:00:05');
    const apache = getTimestampValue('Sun Mar 29 00:00:05 2026');
    const aemError = getTimestampValue('29.03.2026 00:00:05.000');
    const clf = getTimestampValue('29/Mar/2026:00:00:05 +0000');

    expect(iso).toBe(apache);
    expect(iso).toBe(aemError);
    expect(iso).toBe(clf);
    expect(new Date(iso).toISOString()).toBe('2026-03-29T00:00:05.000Z');
  });

  test('a timezone-less ISO stamp is read as UTC, not host-local', () => {
    // `new Date('2026-03-29T00:00:05')` shifts by the host offset, which on a
    // non-UTC host scattered a single mixed batch across parallel timelines.
    const iso = getTimestampValue('2026-03-29T00:00:05');
    expect(iso).toBe(Date.UTC(2026, 2, 29, 0, 0, 5));
    expect(getHourBucket('2026-03-29T00:00:05')).toBe('2026-03-29 00');
  });

  test('an access + dispatcher batch within one window is one incident in order', async () => {
    const result = await analyzeBatch([
      path.join(FIXTURES, 'mixedsort_aemaccess.log'),
      path.join(FIXTURES, 'mixedsort_aemdispatcher.log')
    ]);

    expect(result.summary.byType.access.events).toBe(2);
    expect(result.summary.byType.dispatcher.events).toBe(2);
    expect(result.correlation.summary.totalEvents).toBe(4);

    // Access at 00:10/00:16, dispatcher at 00:12/00:15 — all inside the
    // 30-minute incident window, so the merged timeline is a single incident.
    expect(result.correlation.incidents).toHaveLength(1);
    const incident = result.correlation.incidents[0];
    expect(incident.total).toBe(4);
    expect(incident.startTimestamp).toBe('2026-03-29T00:10:00');
    expect(incident.lastTimestamp).toBe('2026-03-29T00:16:00');

    const order = incident.events.map(event => event.timestamp);
    expect(order).toEqual([
      '2026-03-29T00:10:00',
      'Sun Mar 29 00:12:00 2026',
      'Sun Mar 29 00:15:00 2026',
      '2026-03-29T00:16:00'
    ]);
  });
});

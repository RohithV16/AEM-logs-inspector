const path = require('path');
const { analyzeBatch, collectBatchEvents } = require('../../src/services/batchAnalysisService');
const { getHourBucket, normalizeCorrelationEvent } = require('../../src/services/correlationService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const REQUEST = path.join(FIXTURES, 'batch_hours_aemrequest.log');
const ERROR = path.join(FIXTURES, 'author_aemerror.log');
const DISPATCHER = path.join(FIXTURES, 'dispatcher_aemdispatcher.log');
const HTTPD_ERROR = path.join(FIXTURES, 'dispatcher_httpderror.log');
const CDN = path.join(FIXTURES, 'cdn_2026-03-29.log');
const ACCESS_OFFSET = path.join(FIXTURES, 'access_offset_aemaccess.log');

describe('hourly buckets across timestamp dialects', () => {
  test('every dialect buckets to the same YYYY-MM-DD HH key', () => {
    expect(getHourBucket('29/Mar/2026:05:10:01 +0000')).toBe('2026-03-29 05');
    expect(getHourBucket('05.04.2026 00:00:00.000')).toBe('2026-04-05 00');
    expect(getHourBucket('Sun Mar 29 14:21:00 2026')).toBe('2026-03-29 14');
    expect(getHourBucket('[Mon Mar 30 09:12:33.123456 2026]')).toBe('2026-03-30 09');
    expect(getHourBucket('2026-03-29T14:30:15Z')).toBe('2026-03-29 14');
    expect(getHourBucket('2026-03-29T14:30:15.000Z')).toBe('2026-03-29 14');
  });

  test('an unknown timestamp shape falls back to the parsed instant, null for junk', () => {
    // RFC-1123 style with a comma is not one of the four dialects.
    expect(getHourBucket('Sun, 29 Mar 2026 14:30:15 GMT')).toBe('2026-03-29 14');
    expect(getHourBucket('not a timestamp')).toBeNull();
    expect(getHourBucket('')).toBeNull();
    expect(getHourBucket(undefined)).toBeNull();
  });

  test('the correlation event carries the canonical hour', () => {
    const event = normalizeCorrelationEvent({ timestamp: '29/Mar/2026:05:10:01 +0000', status: 200, method: 'GET', url: '/a' }, { logType: 'request' });
    expect(event.hour).toBe('2026-03-29 05');
  });

  test('a mixed batch reports one hourly axis, not one per dialect', async () => {
    const result = await analyzeBatch([REQUEST, ERROR, DISPATCHER]);

    // Request (CLF), error (DD.MM.YYYY) and dispatcher (day-name) lines that
    // describe the same wall-clock hours used to land in parallel keys such as
    // "29/Mar/2026:0", "29.03.2026 00" and "Sun Mar 29 00".
    const keys = Object.keys(result.timeline).sort();
    expect(keys).toEqual(['2026-03-29 00', '2026-03-29 05', '2026-03-29 14', '2026-04-05 00']);
    const bucketTotal = keys.reduce((sum, key) => sum + result.timeline[key].total, 0);
    expect(bucketTotal).toBe(result.summary.totalEvents);

    // The client-side heatmap groups its columns from these day keys, so the
    // three spellings meant three columns for one day (and none for the NaN ones).
    expect(result.hourlyHeatmap.days).toEqual(['2026-03-29', '2026-04-05']);
    expect(Object.keys(result.hourlyHeatmap.heatmap).sort((a, b) => a - b)).toEqual(['0', '5', '14']);
    expect(result.hourlyHeatmap.heatmap[0]['2026-03-29']).toBe(5);
    expect(result.hourlyHeatmap.heatmap[0]['2026-04-05']).toBe(2);
    // Heatmap totals per (hour, day) must equal the timeline totals per key.
    Object.entries(result.hourlyHeatmap.heatmap).forEach(([hour, days]) => {
      Object.entries(days).forEach(([day, count]) => {
        expect(result.timeline[`${day} ${String(hour).padStart(2, '0')}`].total).toBe(count);
      });
    });

    // hourOfDay is keyed from the last two characters of the bucket; the request
    // and dispatcher events used to produce "NaN" and were invisible to it.
    expect(Object.keys(result.correlation.hourOfDaySeverity).sort((a, b) => a - b)).toEqual(['0', '5', '14']);
    const hourOfDayTotal = Object.values(result.correlation.hourOfDaySeverity)
      .reduce((sum, bucket) => sum + bucket.total, 0);
    expect(hourOfDayTotal).toBe(result.summary.totalEvents);

    // Each source's own timeline now speaks the same axis as the merged one.
    result.sources.forEach((source) => {
      Object.keys(source.timeline).forEach((key) => {
        expect(keys).toContain(key);
      });
    });
  });

  test('an access row carrying a non-UTC offset keys its source timeline on the written clock', async () => {
    /* parseAccessLine rewrites the stamp to UTC ISO (11:32 +0200 -> 09:32) and
       keeps the CLF text in rawTimestamp. The merged timeline, the heatmap and
       the correlation stream read rawTimestamp, but the per-source tracker read
       the rewritten value: one file reported hour 09 in sources[].timeline and
       hour 11 in timeline/heatmap for the same row. */
    const result = await analyzeBatch([ACCESS_OFFSET]);

    const mergedKeys = Object.keys(result.timeline).sort();
    expect(mergedKeys).toEqual(['2026-03-29 11', '2026-03-29 12']);
    expect(Object.keys(result.sources[0].timeline).sort()).toEqual(mergedKeys);

    expect(result.sources[0].timeline['2026-03-29 11']).toEqual({ requests: 2, errors: 1, slow: 0 });
    expect(result.sources[0].timeline['2026-03-29 12']).toEqual({ requests: 1, errors: 0, slow: 0 });
    expect(result.summary.totalEvents).toBe(3);
  });

  test('the hourOfDay filter matches request and dispatcher events', async () => {
    const all = await collectBatchEvents([REQUEST]);
    expect(all.length).toBe(3);

    const atFive = await collectBatchEvents([REQUEST], { hourOfDay: 5 });
    expect(atFive.map(event => event.hour)).toEqual(['2026-03-29 05']);

    /* The bucket key and every client that quotes an hour spell it zero-padded.
       Comparing the raw string meant "05" matched nothing, and `0` is falsy so
       hour 0 silently disabled the filter and returned all three rows. */
    expect((await collectBatchEvents([REQUEST], { hourOfDay: '05' })).map(event => event.hour))
      .toEqual(['2026-03-29 05']);
    expect((await collectBatchEvents([REQUEST], { hourOfDay: '00' })).map(event => event.hour))
      .toEqual(['2026-03-29 00']);
    expect((await collectBatchEvents([REQUEST], { hourOfDay: 0 })).map(event => event.hour))
      .toEqual(['2026-03-29 00']);
    expect((await collectBatchEvents([REQUEST], { hourOfDay: '' })).length).toBe(3);

    const atZero = await collectBatchEvents([DISPATCHER], { hourOfDay: 0 });
    expect(atZero.length).toBeGreaterThan(0);
    atZero.forEach(event => expect(event.hour).toBe('2026-03-29 00'));
  });

  test('date-range filters still bound the merged stream', async () => {
    const inRange = await collectBatchEvents([REQUEST], {
      startDate: '2026-03-29T00:00:00Z',
      endDate: '2026-03-29T06:00:00Z'
    });
    expect(inRange.map(event => event.hour)).toEqual(['2026-03-29 00', '2026-03-29 05']);
  });

  test('CDN and HTTPD error timestamps join the same axis', async () => {
    const cdn = await collectBatchEvents([CDN]);
    cdn.forEach(event => expect(event.hour).toMatch(/^2026-03-29 \d{2}$/));

    const httpd = await collectBatchEvents([HTTPD_ERROR]);
    expect(httpd.length).toBeGreaterThan(0);
    httpd.forEach(event => expect(event.hour).toBe('2020-07-17 02'));
  });

  /* The error log was the last single-file view still slicing the raw line to
     13 characters, so its timeline keys were "05.04.2026 00" (AEM dialect) and
     "2026-03-29T00" (ISO) while every other type keyed "YYYY-MM-DD HH". A bundle
     or dashboard merge of an error log with a request log therefore drew two
     columns for one instant. */
  test('the error-log timeline keys the same axis as the batch stream', async () => {
    const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');
    const cases = [
      ['author_aemerror.log', '2026-04-05 00'],
      ['aemerror_iso_offset.log', '2026-03-29 00']
    ];

    for (const [name, expected] of cases) {
      const file = path.join(FIXTURES, name);
      const single = await analyzeResolvedLogFile(file);
      expect(single.logType).toBe('error');

      const keys = Object.keys(single.payload.timeline);
      expect(keys).toEqual([expected]);

      // Same instant, same key as the normalized correlation event.
      const events = await collectBatchEvents([file]);
      expect(keys).toEqual([...new Set(events.map(event => event.hour))]);
    }
  });

  test('a Cloud Manager bundle merges to one hourly axis', async () => {
    const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');
    const bundle = await analyzeResolvedLogFile(path.join(FIXTURES, 'cloudmanager-bundle.zip'));

    const keys = Object.keys(bundle.payload.timeline);
    expect(keys.length).toBeGreaterThan(0);
    keys.forEach(key => expect(key).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}$/));
  });
});

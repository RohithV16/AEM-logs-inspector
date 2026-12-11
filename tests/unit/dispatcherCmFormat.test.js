const path = require('path');
const { detectLogSignature, parseDispatcherLine, parseDispatcherTimestamp } = require('../../src/parser');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const CM_DISPATCHER = path.join(FIXTURES, 'dispatcher_cm_cd.log');

// Real Cloud Manager / AMS dispatcher lines (issue #19): CLF timestamp, pod instead
// of pid, `-` status, negative and missing durations, `[action miss]` variants.
describe('Cloud Manager / AMS dispatcher format', () => {
  test('the file is detected as dispatcher by content', async () => {
    const signature = await detectLogSignature(CM_DISPATCHER);
    expect(signature.logType).toBe('dispatcher');
    expect(signature.supported).toBe(true);
    expect(signature.matchRatio).toBe(1);
  });

  test('CLF timestamp with zone and pod bracket parses', () => {
    const entry = parseDispatcherLine('[17/Jul/2020:23:48:06 +0000] [I] [cm-p12346-e67891-aem-publish-6c5f7c9dbd-mzcvr] "GET /content/wknd/us/en/adventures.html" - 475ms [publishfarm/0] [action miss] "publish-p12346-e67891.adobeaemcloud.com"');

    expect(entry).not.toBeNull();
    expect(entry.pod).toBe('cm-p12346-e67891-aem-publish-6c5f7c9dbd-mzcvr');
    expect(entry.pid).toBeNull();
    expect(entry.method).toBe('GET');
    expect(entry.url).toBe('/content/wknd/us/en/adventures.html');
    expect(entry.status).toBeNull(); // `-` means unknown, not zero
    expect(entry.responseTime).toBe(475);
    expect(entry.farm).toBe('publishfarm');
    expect(entry.renderer).toBe('0');
    expect(entry.requestAction).toBe('miss');
    expect(entry.parsedTimestamp).toBeInstanceOf(Date);
    expect(entry.parsedTimestamp.toISOString()).toBe('2020-07-17T23:48:06.000Z');
  });

  test('a numeric status is kept when present', () => {
    const entry = parseDispatcherLine('[17/Jul/2020:23:48:07 +0000] [I] [cm-p1-e1-aem-publish-x] "GET /content/x/climbing.html" 302 10ms [publishfarm/0] [action none] "host"');
    expect(entry.status).toBe(302);
    expect(entry.responseTime).toBe(10);
  });

  test('zone-less timestamps, negative and missing durations parse', () => {
    const negative = parseDispatcherLine('[29/Nov/2022:01:31:49] [I] "GET /content/brandA/us/en/home.html" -7728ms [publishfarm/0] [actionmiss] stage.brandA.com');
    expect(negative.parsedTimestamp).toBeInstanceOf(Date);
    expect(negative.responseTime).toBe(-7728);
    expect(negative.requestAction).toBe('miss');
    expect(negative.pod).toBe('');

    const noDuration = parseDispatcherLine('[29/Nov/2022:02:16:23] [I] "GET /content/brandA/us/en/home.html" [publishfarm/0] [actionnone] stage.brandA.com');
    expect(noDuration).not.toBeNull();
    expect(noDuration.responseTime).toBeNull();
    expect(noDuration.farm).toBe('publishfarm');

    const huge = parseDispatcherLine('[29/Nov/2022:07:35:17] [I] "GET /content/brandA/us/en/home.html" 2002280ms [publishfarm/0] [actionnone] stage.brandA.com');
    expect(huge.responseTime).toBe(2002280);
  });

  test('the classic pid form still parses', () => {
    const entry = parseDispatcherLine('[Sun Mar 29 00:00:02 2026] [I] [pid 1 (tid 2)] "GET /content/site.html HTTP/1.1" HIT aem-publish 12ms [publishfarm/0]');
    expect(entry.pid).toBe(1);
    expect(entry.tid).toBe(2);
    expect(entry.pod).toBe('');
    expect(entry.cacheStatus).toBe('HIT');
    expect(entry.httpVersion).toBe('HTTP/1.1');
    expect(entry.responseTime).toBe(12);
  });

  test('an unparseable timestamp does not throw', () => {
    expect(parseDispatcherTimestamp('not a timestamp')).toBeNull();
  });

  test('the hourly timeline buckets by the zone in the line, not the host', async () => {
    // LOG-TYPES.md §1.1 promises that zone-carrying timestamps "sort and bucket
    // identically on a developer machine and on CI". Building the bucket from
    // Date getters broke that: the +0900 line below landed in "14" on UTC and
    // "20" on IST.
    const { analyzeDispatcherLogFromStream } = require('../../src/services/dispatcherLogService');
    const lines = [
      '[17/Jul/2020:23:48:06 +0900] [I] "GET /content/x.html" 200 5ms [publishfarm/0]',
      '[Sun Mar 29 00:00:02 2026] [I] [pid 1 (tid 2)] "GET /content/site.html HTTP/1.1" HIT aem-publish 12ms [publishfarm/0]'
    ];
    const stream = (async function* () {
      for (const line of lines) yield parseDispatcherLine(line);
    })();

    const result = await analyzeDispatcherLogFromStream(stream, null);
    expect(Object.keys(result.timeline).sort()).toEqual(['2020-07-17 23', '2026-03-29 00']);
  });

  test('the whole file analyses instead of being rejected', async () => {
    const { logType, payload } = await analyzeResolvedLogFile(CM_DISPATCHER);
    expect(logType).toBe('dispatcher');
    expect(payload.summary.totalEvents).toBe(5);
    expect(payload.summary.totalRequests).toBeGreaterThanOrEqual(4);
    expect(payload.cacheStatuses).toBeDefined();
    expect(payload.farms.map(entry => entry.farm)).toContain('publishfarm');
  });
});

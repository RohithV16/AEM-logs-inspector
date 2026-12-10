const path = require('path');
const { analyzeBatch } = require('../../src/services/batchAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

describe('batch analysis covers every supported log type', () => {
  const files = [
    path.join(FIXTURES, 'author_aemerror.log'),
    path.join(FIXTURES, 'author_aemaccess.log'),
    path.join(FIXTURES, 'dispatcher_aemdispatcher.log'),
    path.join(FIXTURES, 'dispatcher_httpderror.log')
  ];

  let result;

  beforeAll(async () => {
    result = await analyzeBatch(files);
  });

  test('every file contributes events (dispatcher/httpd/access used to contribute none)', () => {
    expect(result.summary.totalFiles).toBe(4);
    expect(result.summary.totalEvents).toBeGreaterThan(0);

    const byType = result.summary.byType;
    expect(byType.error.events).toBeGreaterThan(0);
    expect(byType.access.events).toBeGreaterThan(0);
    expect(byType.dispatcher.events).toBeGreaterThan(0);
    expect(byType.httpderror.events).toBeGreaterThan(0);
  });

  test('byType carries a bucket for every supported type', () => {
    expect(Object.keys(result.summary.byType).sort()).toEqual(
      ['access', 'cdn', 'dispatcher', 'error', 'httpderror', 'request']
    );
  });

  test('per-source summaries name the type that was detected', () => {
    const types = result.sources.map(source => source.logType).sort();
    expect(types).toEqual(['access', 'dispatcher', 'error', 'httpderror']);
    result.sources.forEach(source => {
      expect(source.eventCount).toBeGreaterThan(0);
    });
  });

  test('dispatcher and Apache fields reach the correlation model', async () => {
    const { normalizeCorrelationEvent } = require('../../src/services/correlationService');
    const { parseDispatcherLine, parseHttpdErrorLine } = require('../../src/parser');

    const dispatcherEntry = parseDispatcherLine('[Sun Mar 29 00:00:02 2026] [I] [pid 1 (tid 2)] "GET /content/site.html HTTP/1.1" HIT aem-publish 12ms [publishfarm/0]');
    const dispatcherEvent = normalizeCorrelationEvent(dispatcherEntry, { logType: 'dispatcher' });
    expect(dispatcherEvent.farm).toBe('publishfarm');
    expect(dispatcherEvent.renderer).toBe('0');
    expect(dispatcherEvent.cache).toBe('HIT');
    expect(dispatcherEvent.title).toBe('/content/site.html');
    expect(dispatcherEvent.severity).toBe('INFO');

    const apacheEntry = parseHttpdErrorLine('[Mon Mar 30 09:12:33.123456 2026] [proxy:error] [pid 12:tid 34] [client 10.0.0.9:54321] AH00898: Error reading from remote server');
    const apacheEvent = normalizeCorrelationEvent(apacheEntry, { logType: 'httpderror' });
    expect(apacheEvent.module).toBe('proxy');
    expect(apacheEvent.errorCode).toBe('AH00898');
    expect(apacheEvent.clientIp).toBe('10.0.0.9');
    expect(apacheEvent.severity).toBe('ERROR');

    const { getTimestampValue } = require('../../src/services/correlationService');
    expect(getTimestampValue(apacheEntry.timestamp)).toBeGreaterThan(0);
  });

  test('a dispatcher log alone is typed dispatcher, not mixed', async () => {
    const onlyDispatcher = await analyzeBatch([path.join(FIXTURES, 'dispatcher_aemdispatcher.log')]);
    const filterOptions = onlyDispatcher.filterOptions || {};
    expect(filterOptions.farms).toEqual(expect.arrayContaining(['publishfarm']));
    expect(filterOptions.filterActions).toEqual(expect.arrayContaining(['ALLOW', 'BLOCK']));
  });
});

describe('batch payload aggregates the pod the filter offers', () => {
  test('pods and packageThreads are keyed by the pod token, matching filterOptions', async () => {
    const result = await analyzeBatch([path.join(FIXTURES, 'author_aemerror.log')]);

    const pod = 'cm-p167805-e1796674-aem-author-5795b955bb-6slp7';
    expect(result.filterOptions.pods).toEqual([pod]);
    // The filter offered the pod while the aggregate was empty: the normalized
    // event carries `pod`, not `instanceId`.
    expect(result.pods[pod]).toBe(2);
    expect(result.packageThreads['com.example.assets']).toMatchObject({ [pod]: 1 });
  });
});

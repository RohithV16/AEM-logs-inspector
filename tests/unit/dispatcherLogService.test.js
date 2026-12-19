const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  analyzeDispatcherLog,
  analyzeDispatcherLogFromStream,
  buildDispatcherFilter,
  countAndExtractDispatcherEntries,
  countAndExtractDispatcherEntriesFromStream
} = require('../../src/services/dispatcherLogService');
const { clearCache } = require('../../src/utils/analysisCache');

describe('dispatcherLogService', () => {
  let tempDir;
  let sampleLogPath;

  const sampleLogLines = [
    // Filter evaluations
    '[Sun Oct 24 07:10:00 2026] [D] [pid 1000 (tid 2000)] Filter /content/geometrixx/en.html: ALLOW',
    '[Sun Oct 24 07:12:00 2026] [D] [pid 1000 (tid 2000)] Filter /system/console: BLOCK',
    '[Sun Oct 24 07:13:00 2026] [D] [pid 1000 (tid 2000)] Filter /system/console: BLOCK',
    '[Sun Oct 24 07:14:00 2026] [D] [pid 1000 (tid 2000)] Filter /admin/config: BLOCK',

    // Request lines (HIT, MISS, REVALIDATE, none)
    '[Sun Oct 24 07:15:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/geometrixx/en.html HTTP/1.1" HIT text/html 20ms [publishfarm/renderer0]',
    '[Sun Oct 24 07:16:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/dam/logo.png HTTP/1.1" HIT image/png 15ms [publishfarm/renderer0]',
    '[Sun Oct 24 07:20:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/geometrixx/en.html HTTP/1.1" MISS text/html 150ms [publishfarm/renderer1]',
    '[Sun Oct 24 07:25:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/page2.html HTTP/1.1" REVALIDATE text/html 80ms [authorfarm/renderer0]',
    '[Sun Oct 24 07:30:00 2026] [I] [pid 1000 (tid 2000)] "POST /bin/query HTTP/1.1" - application/json 650ms [publishfarm/renderer1]',

    // Warnings and Errors
    '[Sun Oct 24 07:40:00 2026] [W] [pid 1000 (tid 2000)] Server publishfarm is busy',
    '[Sun Oct 24 07:45:00 2026] [E] [pid 1000 (tid 2000)] Socket connect failed to renderer0',
    '[Sun Oct 24 08:05:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/geometrixx/en.html HTTP/1.1" HIT text/html 25ms [publishfarm/renderer0]',
    '[Sun Oct 24 08:10:00 2026] [E] [pid 1000 (tid 2000)] Backend renderer1 timeout'
  ];

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disp-test-'));
    sampleLogPath = path.join(tempDir, 'dispatcher.log');
    fs.writeFileSync(sampleLogPath, sampleLogLines.join('\n'), 'utf8');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    clearCache();
  });

  describe('analyzeDispatcherLog & analyzeDispatcherLogFromStream', () => {
    test('calculates correct summary metrics', async () => {
      const result = await analyzeDispatcherLog(sampleLogPath);

      expect(result.summary).toBeDefined();
      expect(result.summary.totalEvents).toBe(13);
      // 6 request lines with method and url
      expect(result.summary.totalRequests).toBe(6);
      // 2 ERROR lines
      expect(result.summary.totalErrors).toBe(2);
      // 1 WARN line
      expect(result.summary.totalWarnings).toBe(1);
      // 1 ALLOW
      expect(result.summary.allowedRequests).toBe(1);
      // 3 BLOCK
      expect(result.summary.blockedRequests).toBe(3);
      // Cache hits: 3 (2 in hour 7, 1 in hour 8)
      expect(result.summary.cacheHits).toBe(3);
      // Cache misses: 1
      expect(result.summary.cacheMisses).toBe(1);
      // Cache revalidates: 1
      expect(result.summary.cacheRevalidates).toBe(1);
      // Cache hit ratio: 3 / (3 + 1 + 1) = 60.0%
      expect(result.summary.cacheHitRatio).toBe(60);
      // Response times: 20, 15, 150, 80, 650, 25 => sum = 940, count = 6 => avg = 156.7
      expect(result.summary.avgResponseTime).toBe(156.7);
      // Slow requests (>500ms): 1 (650ms)
      expect(result.summary.slowRequests).toBe(1);
    });

    test('calculates filter rules and top blocked paths', async () => {
      const result = await analyzeDispatcherLog(sampleLogPath);

      expect(result.filterRules).toBeDefined();
      expect(result.filterRules.allowed).toBe(1);
      expect(result.filterRules.blocked).toBe(3);
      expect(result.filterRules.topBlockedPaths).toEqual([
        { path: '/system/console', count: 2 },
        { path: '/admin/config', count: 1 }
      ]);
    });

    test('calculates farm and renderer distributions', async () => {
      const result = await analyzeDispatcherLog(sampleLogPath);

      expect(result.farms).toEqual([
        { farm: 'publishfarm', count: 5 },
        { farm: 'authorfarm', count: 1 }
      ]);

      expect(result.renderers).toEqual([
        { renderer: 'renderer0', count: 4 },
        { renderer: 'renderer1', count: 2 }
      ]);

      expect(result.cacheStatuses).toEqual({
        HIT: 3,
        MISS: 1,
        REVALIDATE: 1,
        '-': 1
      });
    });

    test('calculates topUrls and slowestRequests', async () => {
      const result = await analyzeDispatcherLog(sampleLogPath);

      expect(result.topUrls.length).toBeGreaterThan(0);
      expect(result.topUrls[0].url).toBe('/content/geometrixx/en.html');
      expect(result.topUrls[0].count).toBe(3);
      // 20, 150, 25 => avg = 65
      expect(result.topUrls[0].avgResponseTime).toBe(65);

      expect(result.slowestRequests.length).toBe(6);
      expect(result.slowestRequests[0]).toMatchObject({
        method: 'POST',
        url: '/bin/query',
        responseTime: 650,
        farm: 'publishfarm',
        renderer: 'renderer1'
      });
    });

    test('calculates hourly timeline', async () => {
      const result = await analyzeDispatcherLog(sampleLogPath);

      expect(result.timeline).toBeDefined();
      const hours = Object.keys(result.timeline).sort();
      expect(hours).toContain('2026-10-24 07');
      expect(hours).toContain('2026-10-24 08');

      const h7 = result.timeline['2026-10-24 07'];
      expect(h7.requests).toBe(5);
      expect(h7.errors).toBe(1);
      expect(h7.warnings).toBe(1);
      expect(h7.blocked).toBe(3);
      expect(h7.hits).toBe(2);
      expect(h7.misses).toBe(1);

      const h8 = result.timeline['2026-10-24 08'];
      expect(h8.requests).toBe(1);
      expect(h8.errors).toBe(1);
      expect(h8.warnings).toBe(0);
      expect(h8.blocked).toBe(0);
      expect(h8.hits).toBe(1);
      expect(h8.misses).toBe(0);
    });

    test('provides filterOptions and results sample list', async () => {
      const result = await analyzeDispatcherLog(sampleLogPath);

      expect(result.filterOptions).toBeDefined();
      expect(result.filterOptions.farms).toContain('publishfarm');
      expect(result.filterOptions.farms).toContain('authorfarm');
      expect(result.filterOptions.levels).toContain('DEBUG');
      expect(result.filterOptions.levels).toContain('INFO');
      expect(result.filterOptions.levels).toContain('WARN');
      expect(result.filterOptions.levels).toContain('ERROR');
      expect(result.filterOptions.filterActions).toContain('ALLOW');
      expect(result.filterOptions.filterActions).toContain('BLOCK');
      expect(result.filterOptions.cacheStatuses).toContain('HIT');

      expect(Array.isArray(result.results)).toBe(true);
      expect(result.results.length).toBeLessThanOrEqual(50);
      expect(result.results.length).toBe(13);
    });

    test('handles progress reporting callback and caching', async () => {
      const progressUpdates = [];
      const onProgress = (p) => progressUpdates.push(p);

      const result = await analyzeDispatcherLog(sampleLogPath, onProgress);
      expect(result.summary.totalEvents).toBe(13);
      expect(progressUpdates.length).toBeGreaterThan(0);
      expect(progressUpdates[progressUpdates.length - 1].percent).toBe(100);

      // Second call without onProgress should hit cache
      const cachedResult = await analyzeDispatcherLog(sampleLogPath);
      expect(cachedResult).toEqual(result);
    });
  });

  describe('buildDispatcherFilter', () => {
    test('filters by level / severity', () => {
      const filter = buildDispatcherFilter({ level: 'ERROR' });
      expect(filter({ level: 'ERROR', message: 'test' })).toBe(true);
      expect(filter({ level: 'WARN', message: 'test' })).toBe(false);

      const sevFilter = buildDispatcherFilter({ severity: 'WARN' });
      expect(sevFilter({ level: 'WARN', message: 'test' })).toBe(true);
      expect(sevFilter({ level: 'INFO', message: 'test' })).toBe(false);
    });

    test('filters by filterAction (ALLOW / BLOCK)', () => {
      const allowFilter = buildDispatcherFilter({ filterAction: 'ALLOW' });
      expect(allowFilter({ filterAction: 'ALLOW' })).toBe(true);
      expect(allowFilter({ action: 'ALLOW' })).toBe(true);
      expect(allowFilter({ filterAction: 'BLOCK' })).toBe(false);

      const blockFilter = buildDispatcherFilter({ filterAction: 'BLOCK' });
      expect(blockFilter({ filterAction: 'BLOCK' })).toBe(true);
      expect(blockFilter({ filterAction: 'ALLOW' })).toBe(false);
    });

    test('filters by farm and cache status', () => {
      const farmFilter = buildDispatcherFilter({ farm: 'publishfarm' });
      expect(farmFilter({ farm: 'publishfarm' })).toBe(true);
      expect(farmFilter({ farm: 'authorfarm' })).toBe(false);

      const cacheFilter = buildDispatcherFilter({ cache: 'HIT' });
      expect(cacheFilter({ cache: 'HIT' })).toBe(true);
      expect(cacheFilter({ cacheStatus: 'HIT' })).toBe(true);
      expect(cacheFilter({ cache: 'MISS' })).toBe(false);
    });

    test('filters by search text and regex', () => {
      const searchSub = buildDispatcherFilter({ search: 'geometrixx' });
      expect(searchSub({ url: '/content/geometrixx/en.html' })).toBe(true);
      expect(searchSub({ message: 'Filter /content/geometrixx: ALLOW' })).toBe(true);
      expect(searchSub({ message: 'Other text' })).toBe(false);

      const searchRegex = buildDispatcherFilter({ search: '^socket connect' });
      expect(searchRegex({ message: 'Socket connect failed' })).toBe(true);
      expect(searchRegex({ message: 'Some other socket error' })).toBe(false);
    });

    test('filters by from and to dates', () => {
      const dateFilter = buildDispatcherFilter({
        from: '2026-10-24T07:15:00Z',
        to: '2026-10-24T07:35:00Z'
      });

      expect(dateFilter({ timestamp: 'Sun Oct 24 07:10:00 2026' })).toBe(false);
      expect(dateFilter({ timestamp: 'Sun Oct 24 07:20:00 2026' })).toBe(true);
      expect(dateFilter({ timestamp: 'Sun Oct 24 07:40:00 2026' })).toBe(false);

      const ddMmFilter = buildDispatcherFilter({
        from: '24.10.2026 07:15:00',
        to: '24.10.2026 07:35:00'
      });
      expect(ddMmFilter({ timestamp: 'Sun Oct 24 07:20:00 2026' })).toBe(true);
      expect(ddMmFilter({ timestamp: 'Sun Oct 24 07:10:00 2026' })).toBe(false);
    });

    test('handles invalid regex gracefully by falling back to substring', () => {
      const filter = buildDispatcherFilter({ search: '[invalid-regex(' });
      expect(filter({ message: 'here is [invalid-regex( text' })).toBe(true);
      expect(filter({ message: 'something else' })).toBe(false);
    });
  });

  describe('countAndExtractDispatcherEntries', () => {
    test('paginates entries correctly', async () => {
      const page1 = await countAndExtractDispatcherEntries(sampleLogPath, {}, 1, 5);
      expect(page1.total).toBe(13);
      expect(page1.entries.length).toBe(5);

      const page2 = await countAndExtractDispatcherEntries(sampleLogPath, {}, 2, 5);
      expect(page2.total).toBe(13);
      expect(page2.entries.length).toBe(5);
      expect(page2.entries[0]).not.toEqual(page1.entries[0]);

      const page3 = await countAndExtractDispatcherEntries(sampleLogPath, {}, 3, 5);
      expect(page3.total).toBe(13);
      expect(page3.entries.length).toBe(3);
    });

    test('applies filter when counting and extracting', async () => {
      const result = await countAndExtractDispatcherEntries(
        sampleLogPath,
        { level: 'ERROR' },
        1,
        10
      );
      expect(result.total).toBe(2);
      expect(result.entries.length).toBe(2);
      expect(result.entries.every(e => e.level === 'ERROR')).toBe(true);
    });

    test('accepts filter predicate function directly', async () => {
      async function* gen() {
        yield { level: 'ERROR', message: 'err1' };
        yield { level: 'INFO', message: 'info1' };
        yield { level: 'ERROR', message: 'err2' };
      }
      const result = await countAndExtractDispatcherEntriesFromStream(gen(), (e) => e.level === 'ERROR');
      expect(result.total).toBe(2);
      expect(result.entries.length).toBe(2);
    });
  });

  describe('edge cases', () => {
    test('handles empty stream gracefully', async () => {
      async function* emptyGen() {}
      const result = await analyzeDispatcherLogFromStream(emptyGen(), null);
      expect(result.summary.totalEvents).toBe(0);
      expect(result.summary.totalRequests).toBe(0);
      expect(result.summary.cacheHitRatio).toBe(0);
      expect(result.summary.avgResponseTime).toBe(0);
      expect(result.topUrls).toEqual([]);
      expect(result.slowestRequests).toEqual([]);
    });
  });
});

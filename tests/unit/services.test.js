const { categorizeError } = require('../../src/categorizer');
const { analyzeAllInOnePass, buildEntryFilter, extractExceptionNames } = require('../../src/services/errorLogService');
const requestLogService = require('../../src/services/requestLogService');
const cdnLogService = require('../../src/services/cdnLogService');
const { analyzeResolvedLogFile, buildAnalysisResponse } = require('../../src/services/logAnalysisService');
const { clearCache } = require('../../src/utils/analysisCache');

describe('categorizer - categorizeError', () => {
  test('categorizes JCR errors', () => {
    const result = categorizeError('javax.jcr.InvalidItemStateException: message', 'com.adobe.Service');
    expect(result).toBe('JCR');
  });

  test('categorizes Sling errors', () => {
    const result = categorizeError('org.apache.sling.api.SlingException', '');
    expect(result).toBe('Sling');
  });

  test('categorizes Oak errors', () => {
    const result = categorizeError('org.apache.jackrabbit.oak.api.CommitFailedException', '');
    expect(result).toBe('Oak');
  });

  test('categorizes performance errors', () => {
    const result = categorizeError('Timeout after 30 seconds', '');
    expect(result).toBe('Performance');
  });

  test('categorizes security errors', () => {
    const result = categorizeError('User authentication failed', '');
    expect(result).toBe('Security');
  });

  test('categorizes replication errors', () => {
    const result = categorizeError('Replication failed for agent', '');
    expect(result).toBe('Replication');
  });

  test('categorizes workflow errors', () => {
    const result = categorizeError('Workflow processing error', '');
    expect(result).toBe('Workflow');
  });

  test('categorizes search errors', () => {
    const result = categorizeError('Query execution failed', '');
    expect(result).toBe('Search');
  });

  test('defaults to Other for unrecognized errors', () => {
    const result = categorizeError('Some random error message', '');
    expect(result).toBe('Other');
  });

  test('matches logger class patterns', () => {
    const result = categorizeError('Some error', 'org.apache.sling.api.ServletResolver');
    expect(result).toBe('Sling');
  });
});

describe('errorLogService - extractExceptionNames', () => {
  test('extracts simple exception names', () => {
    const line = 'java.lang.NullPointerException at line 42';
    const result = extractExceptionNames(line);
    expect(result).toContain('java.lang.NullPointerException');
  });

  test('extracts multiple exceptions', () => {
    const line = 'Caused by: java.io.IOException at Service.java:42 Caused by: java.lang.RuntimeException';
    const result = extractExceptionNames(line);
    expect(result).toContain('java.io.IOException');
    expect(result).toContain('java.lang.RuntimeException');
  });

  test('excludes common logger method names', () => {
    const line = 'handleError (5)java.lang.Exception (1)';
    const result = extractExceptionNames(line);
    expect(result).not.toContain('handleError');
  });

  test('handles exceptions with parentheses count notation', () => {
    const line = 'javax.jcr.InvalidItemStateException (1)org.apache.jackrabbit.oak.api.CommitFailedException (2)';
    const result = extractExceptionNames(line);
    expect(result).toContain('javax.jcr.InvalidItemStateException');
    expect(result).toContain('org.apache.jackrabbit.oak.api.CommitFailedException');
  });

  test('returns empty array for no exceptions', () => {
    const line = 'This is a normal log message without exceptions';
    const result = extractExceptionNames(line);
    expect(result).toEqual([]);
  });

  test('handles empty input', () => {
    expect(extractExceptionNames('')).toEqual([]);
    expect(extractExceptionNames(null)).toEqual([]);
  });
});

describe('requestLogService', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let tempDir;
  let tempRequestLog;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-request-'));
  });

  beforeEach(() => {
    clearCache();
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('analyzeRequestLog parses request/response lines', async () => {
    tempRequestLog = path.join(tempDir, 'request.log');
    const content = [
      '29/Mar/2026:14:30:15 +0000 [12345] -> GET /content/site.html HTTP/1.1 [author-pod]',
      '29/Mar/2026:14:30:16 +0000 [12346] <- 200 text/html 150ms [author-pod]'
    ].join('\n');
    fs.writeFileSync(tempRequestLog, content, 'utf8');

    const result = await requestLogService.analyzeRequestLog(tempRequestLog);

    expect(result.summary.totalRequests).toBeGreaterThan(0);
    expect(result.methods).toBeDefined();
    expect(result.statuses).toBeDefined();
  });

  test('analyzeRequestLog handles empty file', async () => {
    tempRequestLog = path.join(tempDir, 'empty.log');
    fs.writeFileSync(tempRequestLog, '', 'utf8');

    const result = await requestLogService.analyzeRequestLog(tempRequestLog);

    expect(result.summary.totalRequests).toBe(0);
  });

  test('analyzeRequestLog calculates response time percentiles', async () => {
    tempRequestLog = path.join(tempDir, 'timing.log');
    const content = Array(100).fill(null).map((_, i) =>
      `29/Mar/2026:14:30:${String(i % 60).padStart(2, '0')} +0000 [${i}] <- 200 text/html ${100 + i}ms [pod]`
    ).join('\n');
    fs.writeFileSync(tempRequestLog, content, 'utf8');

    const result = await requestLogService.analyzeRequestLog(tempRequestLog);

    expect(result.summary.avgResponseTime).toBeGreaterThan(0);
    expect(result.summary.p50ResponseTime).toBeGreaterThanOrEqual(0);
    expect(result.summary.p95ResponseTime).toBeGreaterThanOrEqual(result.summary.p50ResponseTime);
    expect(result.summary.p99ResponseTime).toBeGreaterThanOrEqual(result.summary.p95ResponseTime);
  });

  test('analyzeRequestLog reuses cached results for unchanged files', async () => {
    tempRequestLog = path.join(tempDir, 'request-cache.log');
    const content = [
      '29/Mar/2026:14:30:15 +0000 [12345] -> GET /content/site.html HTTP/1.1 [author-pod]',
      '29/Mar/2026:14:30:16 +0000 [12346] <- 200 text/html 150ms [author-pod]'
    ].join('\n');
    fs.writeFileSync(tempRequestLog, content, 'utf8');

    const first = await requestLogService.analyzeRequestLog(tempRequestLog);
    const second = await requestLogService.analyzeRequestLog(tempRequestLog);

    expect(second).toBe(first);
  });
});

describe('cdnLogService', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let tempDir;
  let tempCDNLog;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-cdn-'));
  });

  beforeEach(() => {
    clearCache();
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('analyzeCDNLog parses JSON lines format', async () => {
    tempCDNLog = path.join(tempDir, 'cdn.log');
    const content = [
      JSON.stringify({ timestamp: '2026-03-29T14:30:15.000Z', status: 200, method: 'GET', url: '/content/site', cache: 'HIT', host: 'example.com', pop: 'sfo', ttfb: 50, ttlb: 100 }),
      JSON.stringify({ timestamp: '2026-03-29T14:30:16.000Z', status: 200, method: 'GET', url: '/content/site', cache: 'MISS', host: 'example.com', pop: 'sfo', ttfb: 150, ttlb: 200 })
    ].join('\n');
    fs.writeFileSync(tempCDNLog, content, 'utf8');

    const result = await cdnLogService.analyzeCDNLog(tempCDNLog);

    expect(result.summary.totalRequests).toBe(2);
    expect(result.cacheStatuses).toBeDefined();
    expect(result.cacheStatuses.HIT).toBe(1);
    expect(result.cacheStatuses.MISS).toBe(1);
  });

  test('analyzeCDNLog handles empty file', async () => {
    tempCDNLog = path.join(tempDir, 'empty_cdn.log');
    fs.writeFileSync(tempCDNLog, '', 'utf8');

    const result = await cdnLogService.analyzeCDNLog(tempCDNLog);

    expect(result.summary.totalRequests).toBe(0);
  });

  test('analyzeCDNLog aggregates status codes', async () => {
    tempCDNLog = path.join(tempDir, 'status_codes.log');
    const content = [
      JSON.stringify({ timestamp: '2026-03-29T14:30:15.000Z', status: 200, method: 'GET', url: '/ok', cache: 'HIT', host: 'ex.com', pop: 'sfo', ttfb: 50, ttlb: 100 }),
      JSON.stringify({ timestamp: '2026-03-29T14:30:16.000Z', status: 404, method: 'GET', url: '/notfound', cache: 'MISS', host: 'ex.com', pop: 'sfo', ttfb: 10, ttlb: 10 }),
      JSON.stringify({ timestamp: '2026-03-29T14:30:17.000Z', status: 500, method: 'GET', url: '/error', cache: 'MISS', host: 'ex.com', pop: 'sfo', ttfb: 0, ttlb: 0 })
    ].join('\n');
    fs.writeFileSync(tempCDNLog, content, 'utf8');

    const result = await cdnLogService.analyzeCDNLog(tempCDNLog);

    expect(result.statuses[200]).toBe(1);
    expect(result.statuses[404]).toBe(1);
    expect(result.statuses[500]).toBe(1);
  });

  test('analyzeCDNLog calculates POP distribution', async () => {
    tempCDNLog = path.join(tempDir, 'pop_dist.log');
    const content = [
      JSON.stringify({ timestamp: '2026-03-29T14:30:15.000Z', status: 200, method: 'GET', url: '/1', cache: 'HIT', host: 'ex.com', pop: 'sfo', ttfb: 50, ttlb: 100 }),
      JSON.stringify({ timestamp: '2026-03-29T14:30:16.000Z', status: 200, method: 'GET', url: '/2', cache: 'HIT', host: 'ex.com', pop: 'sfo', ttfb: 50, ttlb: 100 }),
      JSON.stringify({ timestamp: '2026-03-29T14:30:17.000Z', status: 200, method: 'GET', url: '/3', cache: 'MISS', host: 'ex.com', pop: 'lax', ttfb: 50, ttlb: 100 })
    ].join('\n');
    fs.writeFileSync(tempCDNLog, content, 'utf8');

    const result = await cdnLogService.analyzeCDNLog(tempCDNLog);

    expect(result.pops).toBeDefined();
    expect(result.pops.sfo).toBe(2);
    expect(result.pops.lax).toBe(1);
  });

  test('analyzeCDNLog reuses cached results for unchanged files', async () => {
    tempCDNLog = path.join(tempDir, 'cdn-cache.log');
    const content = JSON.stringify({
      timestamp: '2026-03-29T14:30:15.000Z',
      status: 200,
      method: 'GET',
      url: '/1',
      cache: 'HIT',
      host: 'ex.com',
      pop: 'sfo',
      ttfb: 50,
      ttlb: 100
    });
    fs.writeFileSync(tempCDNLog, `${content}\n`, 'utf8');

    const first = await cdnLogService.analyzeCDNLog(tempCDNLog);
    const second = await cdnLogService.analyzeCDNLog(tempCDNLog);

    expect(second).toBe(first);
  });
});

describe('errorLogService', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-error-service-'));
  });

  beforeEach(() => {
    clearCache();
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('analyzeAllInOnePass reuses cached results for unchanged files', async () => {
    const errorFile = path.join(tempDir, 'error-cache.log');
    fs.writeFileSync(errorFile, '16.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.A] Failed request\n', 'utf8');

    const first = await analyzeAllInOnePass(errorFile);
    const second = await analyzeAllInOnePass(errorFile);

    expect(second).toBe(first);
  });

  test('buildEntryFilter supports combined from/to filtering with one matching timestamp', () => {
    const filter = buildEntryFilter({
      from: '2026-03-16T14:00:00',
      to: '2026-03-16T15:00:00'
    });

    expect(filter({
      level: 'ERROR',
      message: 'Failed request',
      timestamp: '16.03.2026 14:30:15.123'
    })).toBe(true);
  });
});

describe('requestLogService - Filter Functions', () => {
  const { buildRequestFilter, countMatchingRequestEntries, extractRequestPage, countAndExtractRequestEntries } = require('../../src/services/requestLogService');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let tempDir;
  let tempRequestLog;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-request-filter-'));
    tempRequestLog = path.join(tempDir, 'request.log');
    const content = [
      '04/Apr/2026:00:00:06 +0000 [1] -> GET /api/users HTTP/1.1 [pod-1]',
      '04/Apr/2026:00:00:07 +0000 [2] <- 200 text/html 100ms [pod-1]',
      '04/Apr/2026:00:00:08 +0000 [3] -> POST /api/users HTTP/1.1 [pod-2]',
      '04/Apr/2026:00:00:09 +0000 [4] <- 404 text/html 50ms [pod-2]',
      '04/Apr/2026:00:00:10 +0000 [5] -> GET /api/users/123 HTTP/1.1 [pod-1]',
      '04/Apr/2026:00:00:11 +0000 [6] <- 200 text/html 200ms [pod-1]'
    ].join('\n');
    fs.writeFileSync(tempRequestLog, content, 'utf8');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('buildRequestFilter filters by method', () => {
    const filter = buildRequestFilter({ method: 'GET' });
    expect(filter({ method: 'GET', status: 200 })).toBe(true);
    expect(filter({ method: 'POST', status: 200 })).toBe(false);
  });

  test('buildRequestFilter filters by status', () => {
    const filter = buildRequestFilter({ status: 200 });
    expect(filter({ status: 200 })).toBe(true);
    expect(filter({ status: 404 })).toBe(false);
  });

  test('buildRequestFilter filters by pod', () => {
    const filter = buildRequestFilter({ pod: 'pod-1' });
    expect(filter({ pod: 'pod-1' })).toBe(true);
    expect(filter({ pod: 'pod-2' })).toBe(false);
  });

  test('buildRequestFilter filters by minTime', () => {
    const filter = buildRequestFilter({ minTime: 100 });
    expect(filter({ responseTime: 150 })).toBe(true);
    expect(filter({ responseTime: 50 })).toBe(false);
  });

  test('buildRequestFilter filters by maxTime', () => {
    const filter = buildRequestFilter({ maxTime: 100 });
    expect(filter({ responseTime: 50 })).toBe(true);
    expect(filter({ responseTime: 150 })).toBe(false);
  });

  test('countMatchingRequestEntries counts filtered entries', async () => {
    const count = await countMatchingRequestEntries(tempRequestLog, { method: 'GET' });
    expect(count).toBe(2);
  });

  test('countMatchingRequestEntries with no filters counts all', async () => {
    const count = await countMatchingRequestEntries(tempRequestLog, {});
    expect(count).toBe(6);
  });

  test('extractRequestPage returns paginated results', async () => {
    const result = await extractRequestPage(tempRequestLog, {}, 1, 2);
    expect(result.entries.length).toBeLessThanOrEqual(2);
    expect(result.total).toBe(6);
  });

  test('extractRequestPage returns second page', async () => {
    const result = await extractRequestPage(tempRequestLog, {}, 2, 2);
    expect(result.entries.length).toBeLessThanOrEqual(2);
  });

  test('extractRequestPage filters entries', async () => {
    const result = await extractRequestPage(tempRequestLog, { method: 'GET' }, 1, 10);
    expect(result.total).toBe(2);
  });

  test('countAndExtractRequestEntries returns count and entries', async () => {
    const result = await countAndExtractRequestEntries(tempRequestLog, { method: 'POST' }, 1, 10);
    expect(result.entries.length).toBe(1);
    expect(result.total).toBe(1);
  });
});

describe('cdnLogService - Filter Functions', () => {
  const { buildCDNFilter, countMatchingCDNEntries, extractCDNPage, countAndExtractCDNEntries } = require('../../src/services/cdnLogService');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let tempDir;
  let tempCDNLog;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-cdn-filter-'));
    tempCDNLog = path.join(tempDir, 'cdn.log');
    const content = [
      JSON.stringify({ method: 'GET', status: 200, cache: 'HIT', pop: 'DFW', url: '/1', host: 'ex.com', timestamp: '2026-04-04T00:00:00Z', ttfb: 10, ttlb: 20 }),
      JSON.stringify({ method: 'GET', status: 200, cache: 'MISS', pop: 'LAX', url: '/2', host: 'ex.com', timestamp: '2026-04-04T00:00:01Z', ttfb: 20, ttlb: 30 }),
      JSON.stringify({ method: 'POST', status: 200, cache: 'HIT', pop: 'DFW', url: '/3', host: 'ex.com', timestamp: '2026-04-04T00:00:02Z', ttfb: 15, ttlb: 25 }),
      JSON.stringify({ method: 'GET', status: 404, cache: 'MISS', pop: 'JFK', url: '/4', host: 'ex.com', timestamp: '2026-04-04T00:00:03Z', ttfb: 5, ttlb: 10 })
    ].join('\n');
    fs.writeFileSync(tempCDNLog, content, 'utf8');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('buildCDNFilter filters by method', () => {
    const filter = buildCDNFilter({ method: 'GET' });
    expect(filter({ method: 'GET' })).toBe(true);
    expect(filter({ method: 'POST' })).toBe(false);
  });

  test('buildCDNFilter filters by status', () => {
    const filter = buildCDNFilter({ status: 200 });
    expect(filter({ status: 200 })).toBe(true);
    expect(filter({ status: 404 })).toBe(false);
  });

  test('buildCDNFilter filters by cache', () => {
    const filter = buildCDNFilter({ cache: 'HIT' });
    expect(filter({ cache: 'HIT' })).toBe(true);
    expect(filter({ cache: 'MISS' })).toBe(false);
  });

  test('buildCDNFilter filters by country', () => {
    const filter = buildCDNFilter({ country: 'US' });
    expect(filter({ clientCountry: 'US' })).toBe(true);
    expect(filter({ clientCountry: 'UK' })).toBe(false);
  });

  test('buildCDNFilter filters by pop', () => {
    const filter = buildCDNFilter({ pop: 'DFW' });
    expect(filter({ pop: 'DFW' })).toBe(true);
    expect(filter({ pop: 'LAX' })).toBe(false);
  });

  test('buildCDNFilter filters by host', () => {
    const filter = buildCDNFilter({ host: 'example.com' });
    expect(filter({ host: 'example.com' })).toBe(true);
    expect(filter({ host: 'other.com' })).toBe(false);
  });

  test('buildCDNFilter filters by minTtfb', () => {
    const filter = buildCDNFilter({ minTtfb: 15 });
    expect(filter({ ttfb: 20 })).toBe(true);
    expect(filter({ ttfb: 10 })).toBe(false);
  });

  test('buildCDNFilter filters by maxTtfb', () => {
    const filter = buildCDNFilter({ maxTtfb: 15 });
    expect(filter({ ttfb: 10 })).toBe(true);
    expect(filter({ ttfb: 20 })).toBe(false);
  });

  test('buildCDNFilter filters by minTtlb', () => {
    const filter = buildCDNFilter({ minTtlb: 25 });
    expect(filter({ ttlb: 30 })).toBe(true);
    expect(filter({ ttlb: 20 })).toBe(false);
  });

  test('buildCDNFilter filters by maxTtlb', () => {
    const filter = buildCDNFilter({ maxTtlb: 25 });
    expect(filter({ ttlb: 20 })).toBe(true);
    expect(filter({ ttlb: 30 })).toBe(false);
  });

  test('countMatchingCDNEntries counts filtered entries', async () => {
    const count = await countMatchingCDNEntries(tempCDNLog, { cache: 'HIT' });
    expect(count).toBe(2);
  });

  test('countMatchingCDNEntries with no filters counts all', async () => {
    const count = await countMatchingCDNEntries(tempCDNLog, {});
    expect(count).toBe(4);
  });

  test('extractCDNPage returns paginated results', async () => {
    const result = await extractCDNPage(tempCDNLog, {}, 1, 2);
    expect(result.entries.length).toBeLessThanOrEqual(2);
    expect(result.total).toBe(4);
  });

  test('countAndExtractCDNEntries returns count and entries', async () => {
    const result = await countAndExtractCDNEntries(tempCDNLog, { pop: 'DFW' }, 1, 10);
    expect(result.entries.length).toBe(2);
    expect(result.total).toBe(2);
  });
});

describe('logAnalysisService - Dispatcher and HTTPD Error Integration', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-analysis-services-'));
  });

  beforeEach(() => {
    clearCache();
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('buildAnalysisResponse formats dispatcher result correctly', () => {
    const mockDispatcherResult = {
      summary: { totalEvents: 10, totalRequests: 5, totalErrors: 1, totalWarnings: 2 },
      filterRules: { allowed: 4, blocked: 1, topBlockedPaths: [] },
      farms: [{ farm: 'website', count: 5 }],
      renderers: [{ renderer: 'rend01', count: 5 }],
      cacheStatuses: { HIT: 3, MISS: 2 },
      topUrls: [{ url: '/content/test.html', count: 5, avgResponseTime: 12 }],
      slowestRequests: [{ url: '/content/test.html', responseTime: 50 }],
      timeline: { '2026-03-29 14': { requests: 5 } },
      filterOptions: { farms: ['website'], levels: ['I'], filterActions: ['ALLOW'], cacheStatuses: ['HIT'] },
      results: [{ url: '/content/test.html' }]
    };

    const response = buildAnalysisResponse('dispatcher', mockDispatcherResult, {
      logFamily: 'aem-dispatcher',
      detectedBy: 'filename'
    });

    expect(response.success).toBe(true);
    expect(response.logType).toBe('dispatcher');
    expect(response.logFamily).toBe('aem-dispatcher');
    expect(response.supported).toBe(true);
    expect(response.detectedBy).toBe('filename');
    expect(response.summary).toEqual(mockDispatcherResult.summary);
    expect(response.filterRules).toEqual(mockDispatcherResult.filterRules);
    expect(response.farms).toEqual(mockDispatcherResult.farms);
    expect(response.renderers).toEqual(mockDispatcherResult.renderers);
    expect(response.cacheStatuses).toEqual(mockDispatcherResult.cacheStatuses);
    expect(response.topUrls).toEqual(mockDispatcherResult.topUrls);
    expect(response.slowestRequests).toEqual(mockDispatcherResult.slowestRequests);
    expect(response.timeline).toEqual(mockDispatcherResult.timeline);
    expect(response.filterOptions).toEqual(mockDispatcherResult.filterOptions);
    expect(response.results).toEqual(mockDispatcherResult.results);
  });

  test('buildAnalysisResponse formats httpderror result correctly', () => {
    const mockHttpdErrorResult = {
      summary: { totalEntries: 8, totalErrors: 2, totalWarnings: 3, totalNotices: 3 },
      levels: { error: 2, warn: 3, notice: 3 },
      modules: [{ module: 'proxy', count: 5 }],
      errorCodes: [{ code: 'AH00898', count: 2 }],
      clientIps: [{ ip: '192.168.1.1', count: 4 }],
      groupedMessages: [{ message: 'DNS lookup failure', count: 2 }],
      timeline: { '2026-03-29 14': { total: 8 } },
      filterOptions: { levels: ['error'], modules: ['proxy'], errorCodes: ['AH00898'], clientIps: ['192.168.1.1'] },
      results: [{ message: 'DNS lookup failure' }]
    };

    const response = buildAnalysisResponse('httpderror', mockHttpdErrorResult, {
      logFamily: 'httpd-error',
      detectedBy: 'content'
    });

    expect(response.success).toBe(true);
    expect(response.logType).toBe('httpderror');
    expect(response.logFamily).toBe('httpd-error');
    expect(response.supported).toBe(true);
    expect(response.detectedBy).toBe('content');
    expect(response.summary).toEqual(mockHttpdErrorResult.summary);
    expect(response.levels).toEqual(mockHttpdErrorResult.levels);
    expect(response.modules).toEqual(mockHttpdErrorResult.modules);
    expect(response.errorCodes).toEqual(mockHttpdErrorResult.errorCodes);
    expect(response.clientIps).toEqual(mockHttpdErrorResult.clientIps);
    expect(response.groupedMessages).toEqual(mockHttpdErrorResult.groupedMessages);
    expect(response.timeline).toEqual(mockHttpdErrorResult.timeline);
    expect(response.filterOptions).toEqual(mockHttpdErrorResult.filterOptions);
    expect(response.results).toEqual(mockHttpdErrorResult.results);
  });

  test('analyzeResolvedLogFile analyzes dispatcher logs', async () => {
    const dispatcherFile = path.join(tempDir, 'dispatcher.log');
    const content = [
      '[Sun Mar 29 14:30:15 2026] [D] [pid 1234 (tid 5678)] Filter /content/site.html: ALLOW',
      '[Sun Mar 29 14:30:16 2026] [I] [pid 1234 (tid 5678)] "GET /content/site.html HTTP/1.1" HIT text/html 15ms [website/rend01]',
      '[Sun Mar 29 14:30:17 2026] [W] [pid 1234 (tid 5678)] Filter /system/console: BLOCK'
    ].join('\n');
    fs.writeFileSync(dispatcherFile, content, 'utf8');

    const result = await analyzeResolvedLogFile(dispatcherFile);

    expect(result.logType).toBe('dispatcher');
    expect(result.logFamily).toBe('aem-dispatcher');
    expect(result.payload.success).toBe(true);
    expect(result.payload.summary.totalEvents).toBe(3);
    expect(result.payload.summary.totalRequests).toBe(1);
    expect(result.payload.summary.allowedRequests).toBe(1);
    expect(result.payload.summary.blockedRequests).toBe(1);
    expect(result.payload.summary.totalWarnings).toBe(1);
    expect(result.payload.filterRules.allowed).toBe(1);
    expect(result.payload.filterRules.blocked).toBe(1);
  });

  test('analyzeResolvedLogFile analyzes httpd error logs', async () => {
    const httpdErrorFile = path.join(tempDir, 'httpd_error.log');
    const content = [
      '[Fri Mar 29 14:30:15.123456 2026] [proxy:error] [pid 1234:tid 5678] [client 192.168.1.1:52123] AH00898: DNS lookup failure for backend.example.com',
      '[Fri Mar 29 14:30:16.123456 2026] [mpm_event:notice] [pid 1234:tid 5678] AH00489: Apache/2.4.23 configured -- resuming normal operations',
      '[Fri Mar 29 14:30:17.123456 2026] [ssl:warn] [pid 1234:tid 5678] [client 192.168.1.2:52124] AH02292: Init: Name-based SSL virtual hosts requires OpenSSL 0.9.8f'
    ].join('\n');
    fs.writeFileSync(httpdErrorFile, content, 'utf8');

    const result = await analyzeResolvedLogFile(httpdErrorFile);

    expect(result.logType).toBe('httpderror');
    expect(result.logFamily).toBe('httpd-error');
    expect(result.payload.success).toBe(true);
    expect(result.payload.summary.totalEntries).toBe(3);
    expect(result.payload.summary.totalErrors).toBe(1);
    expect(result.payload.summary.totalNotices).toBe(1);
    expect(result.payload.summary.totalWarnings).toBe(1);
    expect(result.payload.modules.length).toBeGreaterThan(0);
    expect(result.payload.errorCodes.length).toBeGreaterThan(0);
  });
});

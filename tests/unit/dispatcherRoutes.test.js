const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const createFilterRouter = require('../../src/routes/filter');
const createEventsRouter = require('../../src/routes/events');
const { mockAioExecution } = require('../../src/services/cloudManagerService');
const { clearCache } = require('../../src/utils/analysisCache');

describe('Dispatcher & HTTPD Error Routes and Cloud Manager', () => {
  let app;
  let server;
  let baseUrl;
  let tempDir;
  let dispatcherLogPath;
  let httpdErrorLogPath;

  const sampleDispatcherLines = [
    '[Sun Oct 24 07:10:00 2026] [D] [pid 1000 (tid 2000)] Filter /content/geometrixx/en.html: ALLOW',
    '[Sun Oct 24 07:12:00 2026] [D] [pid 1000 (tid 2000)] Filter /system/console: BLOCK',
    '[Sun Oct 24 07:13:00 2026] [D] [pid 1000 (tid 2000)] Filter /system/console: BLOCK',
    '[Sun Oct 24 07:14:00 2026] [D] [pid 1000 (tid 2000)] Filter /admin/config: BLOCK',
    '[Sun Oct 24 07:15:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/geometrixx/en.html HTTP/1.1" HIT text/html 20ms [publishfarm/renderer0]',
    '[Sun Oct 24 07:16:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/dam/logo.png HTTP/1.1" HIT image/png 15ms [publishfarm/renderer0]',
    '[Sun Oct 24 07:20:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/geometrixx/en.html HTTP/1.1" MISS text/html 150ms [publishfarm/renderer1]',
    '[Sun Oct 24 07:25:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/page2.html HTTP/1.1" REVALIDATE text/html 80ms [authorfarm/renderer0]',
    '[Sun Oct 24 07:30:00 2026] [I] [pid 1000 (tid 2000)] "POST /bin/query HTTP/1.1" - application/json 650ms [publishfarm/renderer1]',
    '[Sun Oct 24 07:40:00 2026] [W] [pid 1000 (tid 2000)] Server publishfarm is busy',
    '[Sun Oct 24 07:45:00 2026] [E] [pid 1000 (tid 2000)] Socket connect failed to renderer0',
    '[Sun Oct 24 08:05:00 2026] [I] [pid 1000 (tid 2000)] "GET /content/geometrixx/en.html HTTP/1.1" HIT text/html 25ms [publishfarm/renderer0]',
    '[Sun Oct 24 08:10:00 2026] [E] [pid 1000 (tid 2000)] Backend renderer1 timeout'
  ];

  const sampleHttpdErrorLines = [
    '[Wed May 24 07:10:00 2026] [core:error] [pid 1000:tid 2000] [client 192.168.1.10:12345] AH00124: Request exceeded the limit of 10 internal redirects',
    '[Wed May 24 07:12:00 2026] [core:error] [pid 1000:tid 2000] [client 192.168.1.10:12346] AH00124: Request exceeded the limit of 10 internal redirects',
    '[Wed May 24 07:15:00 2026] [core:crit] [pid 1000:tid 2000] AH00141: Could not initialize random number generator',
    '[Wed May 24 07:20:00 2026] [core:alert] [pid 1000:tid 2000] [client 10.0.0.1:54321] AH00020: Configuration alert',
    '[Wed May 24 07:25:00 2026] [mpm_event:emerg] [pid 1000:tid 2000] AH00488: Server emergency shutdown',
    '[Wed May 24 07:30:00 2026] [ssl:warn] [pid 1000:tid 2000] [client 192.168.1.20:43210] AH01909: RSA certificate CommonName does not match',
    '[Wed May 24 07:35:00 2026] [proxy:warning] [pid 1000:tid 2000] AH00898: DNS lookup failure for backend',
    '[Wed May 24 07:40:00 2026] [mpm_event:notice] [pid 1000:tid 2000] AH00489: Apache/2.4.58 (Unix) OpenSSL/3.0.12 configured -- resuming normal operations',
    '[Wed May 24 08:05:00 2026] [core:info] [pid 1000:tid 2000] [client 192.168.1.30:33445] AH00128: Connection established',
    '[Wed May 24 08:10:00 2026] [core:debug] [pid 1000:tid 2000] AH00129: Debugging connection state',
    '[Wed May 24 08:15:00 2026] [ssl:trace2] [pid 1000:tid 2000] [client 192.168.1.10:12347] AH02008: SSL handshake step trace'
  ];

  beforeAll((done) => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-tests-'));
    dispatcherLogPath = path.join(tempDir, 'dispatcher.log');
    httpdErrorLogPath = path.join(tempDir, 'httpd_error.log');

    fs.writeFileSync(dispatcherLogPath, sampleDispatcherLines.join('\n'), 'utf8');
    fs.writeFileSync(httpdErrorLogPath, sampleHttpdErrorLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(tempDir, 'access.log'), [
      '192.168.1.1 - - [24/May/2026:07:15:00 +0000] "GET /content/page.html HTTP/1.1" 200 1234 "https://example.com" "Mozilla/5.0" 50ms',
      '192.168.1.2 - - [24/May/2026:07:20:00 +0000] "POST /bin/query HTTP/1.1" 500 567 "-" "curl/8.0" 120ms'
    ].join('\n'), 'utf8');

    app = express();
    app.use(express.json());
    app.use('/api', createFilterRouter());
    app.use('/api', createEventsRouter());

    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      done();
    });
  });

  afterAll((done) => {
    if (server) {
      server.close(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
        done();
      });
    } else {
      fs.rmSync(tempDir, { recursive: true, force: true });
      done();
    }
  });

  beforeEach(() => {
    clearCache();
  });

  async function post(endpoint, payload) {
    const response = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const json = await response.json();
    return { status: response.status, body: json };
  }

  describe('POST /api/filter for dispatcher logs', () => {
    test('returns aggregated statistics matching dispatcher schema without filters', async () => {
      const res = await post('/api/filter', { filePath: dispatcherLogPath });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.logType).toBe('dispatcher');

      expect(res.body.summary).toBeDefined();
      expect(res.body.summary.totalEvents).toBe(13);
      expect(res.body.summary.totalRequests).toBe(6);
      expect(res.body.summary.totalErrors).toBe(2);
      expect(res.body.summary.totalWarnings).toBe(1);
      expect(res.body.summary.allowedRequests).toBe(1);
      expect(res.body.summary.blockedRequests).toBe(3);
      expect(res.body.summary.cacheHits).toBe(3);
      expect(res.body.summary.cacheMisses).toBe(1);
      expect(res.body.summary.cacheRevalidates).toBe(1);
      expect(typeof res.body.summary.cacheHitRatio).toBe('number');
      expect(typeof res.body.summary.avgResponseTime).toBe('number');
      expect(res.body.summary.slowRequests).toBe(1);

      expect(res.body.filterRules).toBeDefined();
      expect(res.body.filterRules.allowed).toBe(1);
      expect(res.body.filterRules.blocked).toBe(3);
      expect(Array.isArray(res.body.filterRules.topBlockedPaths)).toBe(true);
      expect(res.body.filterRules.topBlockedPaths[0]).toEqual({ path: '/system/console', count: 2 });

      expect(Array.isArray(res.body.farms)).toBe(true);
      expect(res.body.farms.some(f => f.farm === 'publishfarm')).toBe(true);
      expect(Array.isArray(res.body.renderers)).toBe(true);
      expect(res.body.cacheStatuses).toBeDefined();
      expect(Array.isArray(res.body.topUrls)).toBe(true);
      expect(Array.isArray(res.body.slowestRequests)).toBe(true);
      expect(res.body.timeline).toBeDefined();
    });

    test('applies farm filter', async () => {
      const res = await post('/api/filter', {
        filePath: dispatcherLogPath,
        filters: { farm: 'authorfarm' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.totalRequests).toBe(1);
      expect(res.body.farms).toEqual([{ farm: 'authorfarm', count: 1 }]);
    });

    test('applies filterAction filter', async () => {
      const res = await post('/api/filter', {
        filePath: dispatcherLogPath,
        filters: { filterAction: 'BLOCK' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.totalEvents).toBe(3);
      expect(res.body.summary.blockedRequests).toBe(3);
      expect(res.body.summary.allowedRequests).toBe(0);
    });

    test('applies cache status filter', async () => {
      const res = await post('/api/filter', {
        filePath: dispatcherLogPath,
        filters: { cache: 'HIT' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.cacheHits).toBe(3);
      expect(res.body.summary.cacheMisses).toBe(0);
      expect(res.body.summary.totalRequests).toBe(3);
    });

    test('applies level filter', async () => {
      const res = await post('/api/filter', {
        filePath: dispatcherLogPath,
        filters: { level: 'ERROR' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.totalEvents).toBe(2);
      expect(res.body.summary.totalErrors).toBe(2);
    });
  });

  describe('POST /api/filter for httpderror logs', () => {
    test('returns aggregated statistics matching httpderror schema without filters', async () => {
      const res = await post('/api/filter', { filePath: httpdErrorLogPath });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.logType).toBe('httpderror');

      expect(res.body.summary).toBeDefined();
      expect(res.body.summary.totalEntries).toBe(11);
      expect(res.body.summary.totalErrors).toBe(5);
      expect(res.body.summary.totalWarnings).toBe(2);
      expect(res.body.summary.totalNotices).toBe(1);
      expect(res.body.summary.totalInfo).toBe(1);
      expect(res.body.summary.totalDebug).toBe(2);
      expect(res.body.summary.uniqueErrorCodes).toBe(10);
      expect(res.body.summary.uniqueClients).toBe(4);
      expect(res.body.summary.uniqueModules).toBe(4);

      expect(res.body.levels).toBeDefined();
      expect(Array.isArray(res.body.modules)).toBe(true);
      expect(Array.isArray(res.body.errorCodes)).toBe(true);
      expect(Array.isArray(res.body.clientIps)).toBe(true);
      expect(Array.isArray(res.body.groupedMessages)).toBe(true);
      expect(res.body.timeline).toBeDefined();
    });

    test('applies level filter', async () => {
      const res = await post('/api/filter', {
        filePath: httpdErrorLogPath,
        filters: { level: 'error' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.totalEntries).toBe(2);
      expect(res.body.summary.totalErrors).toBe(2);
    });

    test('applies module filter', async () => {
      const res = await post('/api/filter', {
        filePath: httpdErrorLogPath,
        filters: { module: 'ssl' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.totalEntries).toBe(2);
      expect(res.body.modules).toEqual([{ module: 'ssl', count: 2 }]);
    });

    test('applies errorCode filter', async () => {
      const res = await post('/api/filter', {
        filePath: httpdErrorLogPath,
        filters: { errorCode: 'AH00124' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.totalEntries).toBe(2);
      expect(res.body.errorCodes).toEqual([{ code: 'AH00124', count: 2 }]);
    });

    test('applies clientIp filter', async () => {
      const res = await post('/api/filter', {
        filePath: httpdErrorLogPath,
        filters: { clientIp: '192.168.1.10' }
      });

      expect(res.body.success).toBe(true);
      expect(res.body.summary.totalEntries).toBe(3);
      expect(res.body.clientIps).toEqual([{ ip: '192.168.1.10', count: 3 }]);
    });
  });

  describe('POST /api/filter error handling', () => {
    test('returns error when file path is missing', async () => {
      const res = await post('/api/filter', {});
      expect(res.body.success).toBe(false);
      expect(res.body.error).toMatch(/No file path provided/i);
    });

    test('rejects unsafe regex in search filter', async () => {
      const res = await post('/api/filter', {
        filePath: dispatcherLogPath,
        filters: { search: '(a+)+' }
      });
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBeDefined();
    });
  });

  describe('POST /api/raw-events for dispatcher logs', () => {
    test('paginates dispatcher log entries', async () => {
      const res = await post('/api/raw-events', {
        filePath: dispatcherLogPath,
        page: 1,
        perPage: 5
      });

      expect(res.body.success).toBe(true);
      expect(res.body.logType).toBe('dispatcher');
      expect(res.body.total).toBe(13);
      expect(res.body.page).toBe(1);
      expect(res.body.perPage).toBe(5);
      expect(res.body.totalPages).toBe(3);
      expect(res.body.events).toHaveLength(5);
    });

    test('filters by filterAction and farm', async () => {
      const res = await post('/api/raw-events', {
        filePath: dispatcherLogPath,
        filterAction: 'BLOCK'
      });

      expect(res.body.success).toBe(true);
      expect(res.body.logType).toBe('dispatcher');
      expect(res.body.total).toBe(3);
      expect(res.body.events.every(e => e.filterAction === 'BLOCK')).toBe(true);
    });

    test('filters by cache status', async () => {
      const res = await post('/api/raw-events', {
        filePath: dispatcherLogPath,
        cacheStatus: 'HIT'
      });

      expect(res.body.success).toBe(true);
      expect(res.body.logType).toBe('dispatcher');
      expect(res.body.total).toBe(3);
      expect(res.body.events.every(e => e.cache === 'HIT')).toBe(true);
    });

    test('filters by search term', async () => {
      const res = await post('/api/raw-events', {
        filePath: dispatcherLogPath,
        search: 'timeout'
      });

      expect(res.body.success).toBe(true);
      expect(res.body.total).toBe(1);
      expect(res.body.events[0].message).toMatch(/timeout/i);
    });
  });

  describe('POST /api/raw-events for httpderror logs', () => {
    test('paginates httpd error log entries', async () => {
      const res = await post('/api/raw-events', {
        filePath: httpdErrorLogPath,
        page: 2,
        perPage: 4
      });

      expect(res.body.success).toBe(true);
      expect(res.body.logType).toBe('httpderror');
      expect(res.body.total).toBe(11);
      expect(res.body.page).toBe(2);
      expect(res.body.perPage).toBe(4);
      expect(res.body.totalPages).toBe(3);
      expect(res.body.events).toHaveLength(4);
    });

    test('filters by module and errorCode', async () => {
      const res = await post('/api/raw-events', {
        filePath: httpdErrorLogPath,
        module: 'core',
        errorCode: 'AH00124'
      });

      expect(res.body.success).toBe(true);
      expect(res.body.logType).toBe('httpderror');
      expect(res.body.total).toBe(2);
      expect(res.body.events.every(e => e.module === 'core' && e.errorCode === 'AH00124')).toBe(true);
    });

    test('filters by clientIp', async () => {
      const res = await post('/api/raw-events', {
        filePath: httpdErrorLogPath,
        clientIp: '192.168.1.10'
      });

      expect(res.body.success).toBe(true);
      expect(res.body.total).toBe(3);
      expect(res.body.events.every(e => e.clientIp === '192.168.1.10')).toBe(true);
    });

    test('filters by level', async () => {
      const res = await post('/api/raw-events', {
        filePath: httpdErrorLogPath,
        level: 'error'
      });

      expect(res.body.success).toBe(true);
      expect(res.body.total).toBe(2);
      expect(res.body.events.every(e => e.level.toLowerCase() === 'error')).toBe(true);
    });
  });

  describe('POST /api/raw-events error handling', () => {
    test('returns error when filePath is missing', async () => {
      const res = await post('/api/raw-events', {});
      expect(res.body.success).toBe(false);
      expect(res.body.error).toMatch(/File path required/i);
    });

    test('rejects unsafe regex in search parameter', async () => {
      const res = await post('/api/raw-events', {
        filePath: httpdErrorLogPath,
        search: '(x+)+y'
      });
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBeDefined();
    });

    /* A bound that cannot be parsed was dropped by every per-type matcher, so
       a typo in from/to paged the whole file and still said success:true. */
    test('reports an unparseable from bound instead of ignoring it', async () => {
      const res = await post('/api/raw-events', {
        filePath: httpdErrorLogPath,
        from: 'not-a-date'
      });
      expect(res.body.success).toBe(false);
      expect(res.body.error).toMatch(/Invalid from date/i);
      expect(res.body.events).toBeUndefined();
    });

    test('still accepts a well-formed from bound', async () => {
      const res = await post('/api/raw-events', {
        filePath: httpdErrorLogPath,
        from: '2026-05-24T07:12:00Z',
        perPage: 100
      });
      expect(res.body.success).toBe(true);
      expect(res.body.total).toBe(10);
    });
  });

  describe('Cloud Manager log options mock support', () => {
    test('mock execution returns dispatcher and httpd options', async () => {
      const result = await mockAioExecution(['aio', 'cloudmanager:environment:list-available-log-options']);
      const options = JSON.parse(result.stdout);
      const labels = options.map(o => `${o.service} / ${o.name}`);

      expect(labels).toContain('dispatcher / aemdispatcher');
      expect(labels).toContain('dispatcher / httpderror');
      expect(labels).toContain('dispatcher / httpdaccess');
      expect(labels).toContain('publish / aemaccess');
      expect(labels).toContain('publish / cdn');
      expect(labels).toContain('author / aemaccess');
      expect(labels).toContain('author / aemerror');
      expect(labels).toContain('preview_publish / aemerror');
      expect(labels).toContain('preview_dispatcher / httpderror');
    });

    test('access log routes correctly through filter and raw-events', async () => {
      const filterRes = await post('/api/filter', {
        filePath: path.join(tempDir, 'access.log'),
        filters: {}
      });
      expect(filterRes.body.success).toBe(true);
      expect(filterRes.body.logType).toBe('access');
      expect(filterRes.body.summary.totalRequests).toBe(2);

      const eventsRes = await post('/api/raw-events', {
        filePath: path.join(tempDir, 'access.log'),
        page: 1,
        perPage: 10
      });
      expect(eventsRes.body.success).toBe(true);
      expect(eventsRes.body.logType).toBe('access');
      expect(eventsRes.body.total).toBe(2);
      expect(eventsRes.body.events.length).toBe(2);
    });
  });
});

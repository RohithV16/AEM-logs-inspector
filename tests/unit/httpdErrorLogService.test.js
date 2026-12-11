const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { getHourBucket: canonicalHourBucket } = require('../../src/services/correlationService');
const {
  analyzeHttpdErrorLog,
  analyzeHttpdErrorLogFromStream,
  buildHttpdErrorFilter,
  getHourBucket,
  countAndExtractHttpdErrorEntries,
  countAndExtractHttpdErrorEntriesFromStream,
  countMatchingHttpdErrorEntries,
  extractHttpdErrorPage,
  shouldUseWorkerForAnalysis,
  runAnalysisWorker
} = require('../../src/services/httpdErrorLogService');
const { clearCache } = require('../../src/utils/analysisCache');

describe('httpdErrorLogService', () => {
  let tempDir;
  let sampleLogPath;

  const sampleLogLines = [
    // Hour 07 - Errors (emerg, alert, crit, error)
    '[Wed May 24 07:10:00 2026] [core:error] [pid 1000:tid 2000] [client 192.168.1.10:12345] AH00124: Request exceeded the limit of 10 internal redirects',
    '[Wed May 24 07:12:00 2026] [core:error] [pid 1000:tid 2000] [client 192.168.1.10:12346] AH00124: Request exceeded the limit of 10 internal redirects',
    '[Wed May 24 07:15:00 2026] [core:crit] [pid 1000:tid 2000] AH00141: Could not initialize random number generator',
    '[Wed May 24 07:20:00 2026] [core:alert] [pid 1000:tid 2000] [client 10.0.0.1:54321] AH00020: Configuration alert',
    '[Wed May 24 07:25:00 2026] [mpm_event:emerg] [pid 1000:tid 2000] AH00488: Server emergency shutdown',

    // Hour 07 - Warnings (warn, warning)
    '[Wed May 24 07:30:00 2026] [ssl:warn] [pid 1000:tid 2000] [client 192.168.1.20:43210] AH01909: RSA certificate CommonName does not match',
    '[Wed May 24 07:35:00 2026] [proxy:warning] [pid 1000:tid 2000] AH00898: DNS lookup failure for backend',

    // Hour 07 - Notice
    '[Wed May 24 07:40:00 2026] [mpm_event:notice] [pid 1000:tid 2000] AH00489: Apache/2.4.58 (Unix) OpenSSL/3.0.12 configured -- resuming normal operations',

    // Hour 08 - Info & Debug/Trace
    '[Wed May 24 08:05:00 2026] [core:info] [pid 1000:tid 2000] [client 192.168.1.30:33445] AH00128: Connection established',
    '[Wed May 24 08:10:00 2026] [core:debug] [pid 1000:tid 2000] AH00129: Debugging connection state',
    '[Wed May 24 08:15:00 2026] [ssl:trace2] [pid 1000:tid 2000] [client 192.168.1.10:12347] AH02008: SSL handshake step trace'
  ];

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'httpd-err-test-'));
    sampleLogPath = path.join(tempDir, 'httpd_error.log');
    fs.writeFileSync(sampleLogPath, sampleLogLines.join('\n'), 'utf8');
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    clearCache();
  });

  describe('analyzeHttpdErrorLog & analyzeHttpdErrorLogFromStream', () => {
    test('calculates correct summary metrics', async () => {
      const result = await analyzeHttpdErrorLog(sampleLogPath);

      expect(result.summary).toBeDefined();
      expect(result.summary.totalEntries).toBe(11);
      expect(result.summary.totalErrors).toBe(5);
      expect(result.summary.totalWarnings).toBe(2);
      expect(result.summary.totalNotices).toBe(1);
      expect(result.summary.totalInfo).toBe(1);
      expect(result.summary.totalDebug).toBe(2);
      expect(result.summary.uniqueErrorCodes).toBe(10);
      expect(result.summary.uniqueClients).toBe(4);
      expect(result.summary.uniqueModules).toBe(4);
    });

    test('calculates levels, modules, error codes, and client IPs distributions', async () => {
      const result = await analyzeHttpdErrorLog(sampleLogPath);

      expect(result.levels).toEqual({
        error: 2,
        crit: 1,
        alert: 1,
        emerg: 1,
        warn: 1,
        warning: 1,
        notice: 1,
        info: 1,
        debug: 1,
        trace2: 1
      });

      expect(result.modules[0]).toEqual({ module: 'core', count: 6 });
      expect(result.modules).toEqual(
        expect.arrayContaining([
          { module: 'core', count: 6 },
          { module: 'mpm_event', count: 2 },
          { module: 'ssl', count: 2 },
          { module: 'proxy', count: 1 }
        ])
      );

      expect(result.errorCodes[0]).toEqual({ code: 'AH00124', count: 2 });
      expect(result.errorCodes.find(e => e.code === 'AH00141')).toEqual({ code: 'AH00141', count: 1 });

      expect(result.clientIps[0]).toEqual({ ip: '192.168.1.10', count: 3 });
      expect(result.clientIps).toEqual(
        expect.arrayContaining([
          { ip: '192.168.1.10', count: 3 },
          { ip: '10.0.0.1', count: 1 },
          { ip: '192.168.1.20', count: 1 },
          { ip: '192.168.1.30', count: 1 }
        ])
      );
    });

    test('groups recurring messages with examples and metadata', async () => {
      const result = await analyzeHttpdErrorLog(sampleLogPath);

      expect(Array.isArray(result.groupedMessages)).toBe(true);
      const topGroup = result.groupedMessages[0];
      expect(topGroup.errorCode).toBe('AH00124');
      expect(topGroup.count).toBe(2);
      expect(topGroup.level).toBe('error');
      expect(topGroup.module).toBe('core');
      expect(topGroup.examples.length).toBe(2);
      expect(topGroup.examples[0]).toHaveProperty('timestamp');
      expect(topGroup.examples[0]).toHaveProperty('clientIp', '192.168.1.10');
      expect(topGroup.examples[0]).toHaveProperty('pid', 1000);
      expect(topGroup.examples[0]).toHaveProperty('tid', 2000);
      expect(topGroup.examples[0]).toHaveProperty('rawLine');
    });

    test('aggregates hourly timeline metrics', async () => {
      const result = await analyzeHttpdErrorLog(sampleLogPath);

      expect(result.timeline).toBeDefined();
      expect(result.timeline['2026-05-24 07']).toEqual({
        total: 8,
        errors: 5,
        warnings: 2,
        notices: 1,
        info: 0,
        debug: 0
      });
      expect(result.timeline['2026-05-24 08']).toEqual({
        total: 3,
        errors: 0,
        warnings: 0,
        notices: 0,
        info: 1,
        debug: 2
      });
    });

    test('buckets the wall clock written in the line, not the host zone', async () => {
      /* A spring-forward day: 02:30 does not exist on Europe/Berlin. Building
         the key from Date getters moved that line into hour 03 on a Berlin host
         while UTC/IST hosts kept hour 02, so the same log gave different
         timelines per machine. The bucket must follow the written fields. */
      const gapLog = path.join(tempDir, 'dst_gap.log');
      fs.writeFileSync(gapLog, [
        'Sun Mar 29 02:30:00.000000 2026 [core:error] [pid 1:tid 2] [client 10.0.0.9] AH00001: gap',
        'Sun Mar 29 03:30:00.000000 2026 [core:warn] [pid 1:tid 2] [client 10.0.0.9] AH00002: after'
      ].join('\n'), 'utf8');

      const script = `
        const svc = require(${JSON.stringify(path.join(__dirname, '..', '..', 'src', 'services', 'httpdErrorLogService'))});
        svc.analyzeHttpdErrorLog(${JSON.stringify(gapLog)}).then(r => console.log(JSON.stringify(r.timeline)));
      `;
      const zones = ['UTC', 'Europe/Berlin', 'Asia/Kolkata'];
      for (const zone of zones) {
        const out = execFileSync(process.execPath, ['-e', script], {
          env: { ...process.env, TZ: zone },
          encoding: 'utf8'
        }).trim();
        expect({ zone, timeline: JSON.parse(out) }).toEqual({
          zone,
          timeline: {
            '2026-03-29 02': { total: 1, errors: 1, warnings: 0, notices: 0, info: 0, debug: 0 },
            '2026-03-29 03': { total: 1, errors: 0, warnings: 1, notices: 0, info: 0, debug: 0 }
          }
        });
      }
    });

    test('delegates to the canonical hourly derivation for every dialect', () => {
      const stamps = [
        'Sun Mar 29 02:30:00.000000 2026',
        '[Wed Oct 11 14:32:52 2000]',
        'Fri Jul 17 02:19:48.093820 2020',
        '29/Mar/2026:05:10:01 +0000'
      ];
      for (const timestamp of stamps) {
        expect(getHourBucket({ timestamp })).toBe(canonicalHourBucket(timestamp));
      }
      expect(getHourBucket({})).toBeNull();
      expect(getHourBucket(null)).toBeNull();
    });

    test('returns sorted filterOptions and top results', async () => {
      const result = await analyzeHttpdErrorLog(sampleLogPath);

      expect(result.filterOptions).toEqual({
        levels: ['alert', 'crit', 'debug', 'emerg', 'error', 'info', 'notice', 'trace2', 'warn', 'warning'],
        modules: ['core', 'mpm_event', 'proxy', 'ssl'],
        errorCodes: [
          'AH00020', 'AH00124', 'AH00128', 'AH00129', 'AH00141',
          'AH00488', 'AH00489', 'AH00898', 'AH01909', 'AH02008'
        ],
        clientIps: ['10.0.0.1', '192.168.1.10', '192.168.1.20', '192.168.1.30']
      });

      expect(result.results.length).toBe(11);
      expect(result.results[0]).toHaveProperty('errorCode', 'AH00124');
    });

    test('handles progress reporting and caching', async () => {
      const progressUpdates = [];
      const onProgress = (p) => progressUpdates.push(p);

      const result = await analyzeHttpdErrorLog(sampleLogPath, onProgress);
      expect(result.summary.totalEntries).toBe(11);
      expect(progressUpdates.length).toBeGreaterThan(0);
      expect(progressUpdates[progressUpdates.length - 1].percent).toBe(100);

      // Subsequent call without onProgress should return cached result
      const cachedResult = await analyzeHttpdErrorLog(sampleLogPath);
      expect(cachedResult).toEqual(result);
    });
  });

  describe('buildHttpdErrorFilter', () => {
    test('filters by level / severity', () => {
      const errorFilter = buildHttpdErrorFilter({ level: 'error' });
      expect(errorFilter({ level: 'error', message: 'test' })).toBe(true);
      expect(errorFilter({ level: 'warn', message: 'test' })).toBe(false);

      const sevFilter = buildHttpdErrorFilter({ severity: 'warn' });
      expect(sevFilter({ level: 'warn', message: 'test' })).toBe(true);
      expect(sevFilter({ level: 'info', message: 'test' })).toBe(false);

      const allFilter = buildHttpdErrorFilter({ level: 'ALL' });
      expect(allFilter({ level: 'notice', message: 'test' })).toBe(true);
    });

    test('filters by module', () => {
      const filter = buildHttpdErrorFilter({ module: 'core' });
      expect(filter({ module: 'core' })).toBe(true);
      expect(filter({ module: 'ssl' })).toBe(false);
    });

    test('filters by errorCode / code', () => {
      const codeFilter1 = buildHttpdErrorFilter({ errorCode: 'AH00124' });
      expect(codeFilter1({ errorCode: 'AH00124' })).toBe(true);
      expect(codeFilter1({ errorCode: 'AH00141' })).toBe(false);

      const codeFilter2 = buildHttpdErrorFilter({ code: 'AH00141' });
      expect(codeFilter2({ errorCode: 'AH00141' })).toBe(true);
      expect(codeFilter2({ errorCode: 'AH00124' })).toBe(false);
    });

    test('filters by clientIp / ip', () => {
      const ipFilter1 = buildHttpdErrorFilter({ clientIp: '192.168.1.10' });
      expect(ipFilter1({ clientIp: '192.168.1.10' })).toBe(true);
      expect(ipFilter1({ clientIp: '10.0.0.1' })).toBe(false);

      const ipFilter2 = buildHttpdErrorFilter({ ip: '10.0.0.1' });
      expect(ipFilter2({ clientIp: '10.0.0.1' })).toBe(true);
      expect(ipFilter2({ clientIp: '192.168.1.10' })).toBe(false);
    });

    test('filters by search text and regex', () => {
      const searchSub = buildHttpdErrorFilter({ search: 'internal redirects' });
      expect(searchSub({ message: 'Request exceeded the limit of 10 internal redirects' })).toBe(true);
      expect(searchSub({ message: 'Other message' })).toBe(false);

      const searchCode = buildHttpdErrorFilter({ search: 'AH00141' });
      expect(searchCode({ errorCode: 'AH00141', message: 'Random number generator' })).toBe(true);

      const searchRegex = buildHttpdErrorFilter({ search: '^could not' });
      expect(searchRegex({ message: 'Could not initialize random' })).toBe(true);
      expect(searchRegex({ message: 'Another failure: could not initialize' })).toBe(false);

      // Fallback for invalid regex
      const safeFallback = buildHttpdErrorFilter({ search: '[invalid-regex(' });
      expect(safeFallback({ message: 'Text with [invalid-regex( here' })).toBe(true);
      expect(safeFallback({ message: 'Unrelated text' })).toBe(false);
    });

    test('filters by from and to dates in various formats', () => {
      const isoFilter = buildHttpdErrorFilter({
        from: '2026-05-24T07:12:00Z',
        to: '2026-05-24T07:30:00Z'
      });
      expect(isoFilter({ timestamp: 'Wed May 24 07:10:00 2026' })).toBe(false);
      expect(isoFilter({ timestamp: 'Wed May 24 07:20:00 2026' })).toBe(true);
      expect(isoFilter({ timestamp: 'Wed May 24 07:40:00 2026' })).toBe(false);

      const ddMmFilter = buildHttpdErrorFilter({
        from: '24.05.2026 07:12:00',
        to: '24.05.2026 07:30:00'
      });
      expect(ddMmFilter({ timestamp: 'Wed May 24 07:20:00 2026' })).toBe(true);
      expect(ddMmFilter({ timestamp: 'Wed May 24 07:10:00 2026' })).toBe(false);

      const httpdTsFilter = buildHttpdErrorFilter({
        from: 'Wed May 24 07:12:00 2026',
        to: 'Wed May 24 07:30:00 2026'
      });
      expect(httpdTsFilter({ timestamp: 'Wed May 24 07:20:00 2026' })).toBe(true);
      expect(httpdTsFilter({ timestamp: 'Wed May 24 07:10:00 2026' })).toBe(false);
    });
  });

  describe('countAndExtractHttpdErrorEntries and pagination helpers', () => {
    test('paginates entries correctly', async () => {
      const page1 = await countAndExtractHttpdErrorEntries(sampleLogPath, {}, 1, 5);
      expect(page1.total).toBe(11);
      expect(page1.entries.length).toBe(5);

      const page2 = await countAndExtractHttpdErrorEntries(sampleLogPath, {}, 2, 5);
      expect(page2.total).toBe(11);
      expect(page2.entries.length).toBe(5);
      expect(page2.entries[0]).not.toEqual(page1.entries[0]);

      const page3 = await extractHttpdErrorPage(sampleLogPath, {}, 3, 5);
      expect(page3.total).toBe(11);
      expect(page3.entries.length).toBe(1);
    });

    test('counts matching entries with filter', async () => {
      const totalErrors = await countMatchingHttpdErrorEntries(sampleLogPath, { level: 'error' });
      expect(totalErrors).toBe(2);

      const totalCore = await countMatchingHttpdErrorEntries(sampleLogPath, { module: 'core' });
      expect(totalCore).toBe(6);
    });

    test('accepts filter predicate function directly', async () => {
      const predicate = (entry) => entry.errorCode === 'AH00124';
      const result = await countAndExtractHttpdErrorEntries(sampleLogPath, predicate, 1, 10);
      expect(result.total).toBe(2);
      expect(result.entries.length).toBe(2);
    });

    test('handles empty stream gracefully', async () => {
      async function* emptyStream() {}
      const result = await analyzeHttpdErrorLogFromStream(emptyStream());
      expect(result.summary.totalEntries).toBe(0);
      expect(result.summary.totalErrors).toBe(0);
      expect(result.results).toEqual([]);
      expect(result.groupedMessages).toEqual([]);
    });
  });

  describe('Worker and threshold integration', () => {
    test('shouldUseWorkerForAnalysis checks threshold and options', () => {
      expect(shouldUseWorkerForAnalysis(sampleLogPath, { disableWorker: true })).toBe(false);
      expect(shouldUseWorkerForAnalysis('/non/existent/path')).toBe(false);
      expect(shouldUseWorkerForAnalysis(sampleLogPath)).toBe(false);
    });

    test('runAnalysisWorker executes analyzeWorker thread for httpderror service', async () => {
      const workerResult = await runAnalysisWorker(sampleLogPath);
      expect(workerResult).toBeDefined();
      expect(workerResult.summary.totalEntries).toBe(11);
      expect(workerResult.summary.totalErrors).toBe(5);
    });
  });
});

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/* Regression suite for the defects a cross-cutting audit found in the
   parser/batch/correlation/archive work. Each case reproduces the original
   faulty behaviour, so a future change that reintroduces it fails here. */

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const CLI = path.join(__dirname, '..', '..', 'src', 'index.js');

const {
  collectBatchEvents,
  analyzeBatch
} = require('../../src/services/batchAnalysisService');
const {
  getTimestampValue,
  getHourBucket,
  buildCorrelationData
} = require('../../src/services/correlationService');
const {
  analyzeLogBatch,
  analyzeLogBatchFilters
} = require('../../src/services/multiErrorAnalysisService');
const { analyzeRequestLog } = require('../../src/services/requestLogService');
const { parseAccessLine, detectLogSignature } = require('../../src/parser');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');
const { countMatchingEntries } = require('../../src/services/errorLogService');
const { countMatchingDispatcherEntries } = require('../../src/services/dispatcherLogService');

/* ---- minimal stored/broken ZIP writer (mirrors cliBundleExit.test.js) ---- */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index++) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

/** files: { name: { text, method } } */
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, spec] of Object.entries(files)) {
    const text = typeof spec === 'string' ? spec : spec.text;
    const method = typeof spec === 'string' ? 0 : (spec.method || 0);
    const nameBuffer = Buffer.from(name, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    locals.push(local, nameBuffer, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);

    offset += local.length + nameBuffer.length + data.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuffer, end]);
}

describe('regressions found by the cross-cutting audit', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-reg-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('a zone-less ISO date bound means UTC in the batch matcher, as everywhere else', async () => {
    const file = path.join(FIXTURES, 'mixedsort_aemaccess.log');

    const fromBound = await collectBatchEvents([file], {
      from: '2026-03-29T00:15:00',
      to: '2026-03-30T00:00:00'
    });
    const toBound = await collectBatchEvents([file], {
      from: '2026-03-29T00:00:00',
      to: '2026-03-29T00:12:00'
    });

    // Rows are 00:10:00 and 00:16:00Z. Reading the bound as host-local admitted
    // the first row early and dropped the second west of Greenwich.
    expect(fromBound).toHaveLength(1);
    expect(toBound).toHaveLength(1);
  });

  test('a zone-less CLF dispatcher stamp resolves to its instant, not epoch 0', async () => {
    const stamp = '29/Nov/2022:07:35:17';
    expect(new Date(getTimestampValue(stamp)).toISOString()).toBe('2022-11-29T07:35:17.000Z');
    expect(getHourBucket(stamp)).toBe('2022-11-29 07');

    const events = await collectBatchEvents([path.join(FIXTURES, 'dispatcher_cm_cd.log')], {
      from: '2022-11-29T00:00:00Z'
    });
    // Three rows carry the 2022 zone-less shape; all of them used to resolve to
    // 1970 and fail every from-bound.
    expect(events.length).toBe(3);

    // 45 min and 319 min apart, both past the 30-minute incident window.
    expect(buildCorrelationData(events).incidents).toHaveLength(3);
  });

  test('a pod chip selects the events it was counted from', async () => {
    const file = path.join(FIXTURES, 'author_aemrequest.log');
    const all = await collectBatchEvents([file]);
    expect(all.length).toBeGreaterThan(0);

    const pod = all[0].pod;
    expect(pod).toBeTruthy();
    expect(await collectBatchEvents([file], { pod })).toHaveLength(all.length);
  });

  test('the filtered batch counts access rows and invents no log errors', async () => {
    const files = [
      path.join(FIXTURES, 'author_aemaccess.log'),
      path.join(FIXTURES, 'publish_httpdaccess_unknown_status_timing.log')
    ];
    const full = await analyzeLogBatch(files);
    const filtered = await analyzeLogBatchFilters(files, {});

    expect(full.summary.totalRequests).toBeGreaterThan(0);
    expect(filtered.summary.totalRequests).toBe(full.summary.totalRequests);
    // A 4xx/5xx status is not a log error; both endpoints must agree.
    expect(filtered.summary.totalErrors).toBe(full.summary.totalErrors);
    expect(Object.keys(filtered.methods || {}).length).toBeGreaterThan(0);
    expect(Object.keys(filtered.clientIps || {}).length).toBeGreaterThan(0);
  });

  test('analyze and batch agree on one hourly axis', async () => {
    const file = path.join(FIXTURES, 'batch_hours_aemrequest.log');
    const analyzed = await analyzeRequestLog(file);
    const events = await collectBatchEvents([file]);

    const hours = Object.keys(analyzed.timeline).sort();
    expect(hours.every(hour => /^\d{4}-\d{2}-\d{2} \d{2}$/.test(hour))).toBe(true);
    expect(hours).toEqual([...new Set(events.map(event => event.hour))].sort());
  });

  test('a dispatcher bound on a zone-carrying stamp is host independent', async () => {
    const kept = await countMatchingDispatcherEntries(path.join(FIXTURES, 'dispatcher_cm_cd.log'), {
      to: '2020-07-17T23:48:06Z'
    });
    // Exactly one row is at the bound; the host-local rebuild shifted the others
    // in or out depending on the machine's offset.
    expect(kept).toBe(1);
  });

  test('RFC-1123 and space-separated bounds are parsed instead of silently dropped', async () => {
    const file = path.join(FIXTURES, 'author_aemerror.log');
    const rfc = await countMatchingEntries(file, {
      from: 'Sun, 05 Apr 2026 00:00:01 GMT',
      to: '2026-05-01T00:00:00Z'
    });
    const spaced = await countMatchingEntries(file, {
      from: '2026-04-05 00:00:01',
      to: '2026-05-01T00:00:00Z'
    });

    expect(rfc).toBe(1);
    expect(spaced).toBe(1);
  });

  test('a batch search only looks at content, never at the file name', async () => {
    const file = path.join(FIXTURES, 'publish_httpdaccess_unknown_status.log');
    const events = await collectBatchEvents([file], { search: 'publish_httpdaccess_unknown_status' });
    expect(events).toHaveLength(0);
  });

  test('an exception filter sees the stack trace in the filtered batch', async () => {
    const files = [
      path.join(FIXTURES, 'author_aemerror.log'),
      path.join(FIXTURES, 'aemerror_iso_offset.log')
    ];
    const filtered = await analyzeLogBatchFilters(files, { exception: 'SocketTimeoutException' });
    expect(filtered.summary.totalEvents).toBeGreaterThan(0);
  });

  test('the clientIp chip published in filterOptions actually filters', async () => {
    const files = [
      path.join(FIXTURES, 'author_aemaccess.log'),
      path.join(FIXTURES, 'dispatcher_httpderror.log')
    ];
    const all = await collectBatchEvents(files);
    const filtered = await collectBatchEvents(files, { clientIp: '10.0.0.7' });

    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.length).toBeLessThan(all.length);
    filtered.forEach(event => expect(event.clientIp).toBe('10.0.0.7'));
  });

  test('byType accounts for a file whose type is unknown', async () => {
    const result = await analyzeLogBatch([
      path.join(FIXTURES, 'plain_text.log'),
      path.join(FIXTURES, 'author_aemerror.log')
    ]);
    const files = Object.values(result.summary.byType).reduce((sum, bucket) => sum + bucket.files, 0);
    expect(files).toBe(result.summary.totalFiles);
  });

  test('a member that cannot be decompressed fails alone and stays failed on rerun', async () => {
    const archivePath = path.join(tempDir, 'partial.zip');
    const errorLog = fs.readFileSync(path.join(FIXTURES, 'author_aemerror.log'), 'utf8');
    fs.writeFileSync(archivePath, buildZip({
      'good.log': { text: errorLog, method: 0 },
      // Method 12 (bzip2) is not supported by the extractor: this member must
      // fail without aborting the archive or losing the good one.
      'other.log': { text: errorLog, method: 12 }
    }));

    const previousDir = process.env.AEM_LOG_EXTRACT_DIR;
    process.env.AEM_LOG_EXTRACT_DIR = path.join(tempDir, 'extracted');
    try {
      for (const run of [1, 2]) {
        const { payload } = await analyzeResolvedLogFile(archivePath);
        expect(payload.summary.analyzedFiles).toBe(1);
        expect(payload.summary.failedFiles).toBe(1);
        expect(payload.summary.totalFiles).toBe(2);
        expect(payload.warnings.join(' ')).toMatch(/Could not extract this archive member/);
        // No duplicate of the good member from a partial-cache re-extraction.
        expect(payload.files.filter(file => file.fileName.startsWith('good')).length).toBe(1);
        expect(run).toBeLessThanOrEqual(2);
      }
    } finally {
      if (previousDir === undefined) delete process.env.AEM_LOG_EXTRACT_DIR;
      else process.env.AEM_LOG_EXTRACT_DIR = previousDir;
    }
  });

  test('a bundle capped at 2000 rows says that it was capped', async () => {
    const archivePath = path.join(tempDir, 'big.zip');
    const files = {};
    for (const day of ['01', '02', '03']) {
      const lines = [];
      for (let index = 0; index < 1000; index++) {
        lines.push(`05.04.2026 00:00:00.000 [cm-p1-e1-aem-author-x] *ERROR* [com.example.A] unique failure ${day}-${index}`);
      }
      files[`author_aemerror_day${day}.log`] = { text: lines.join('\n'), method: 0 };
    }
    fs.writeFileSync(archivePath, buildZip(files));

    const previousDir = process.env.AEM_LOG_EXTRACT_DIR;
    process.env.AEM_LOG_EXTRACT_DIR = path.join(tempDir, 'extracted-big');
    try {
      const { payload } = await analyzeResolvedLogFile(archivePath);
      const rows = Object.values(payload.summary.byType).reduce((sum, bucket) => sum + bucket.rows, 0);
      expect(rows).toBe(3000);
      expect(payload.results).toHaveLength(2000);
      expect(payload.resultsTruncated).toBe(true);
      expect(payload.warnings.join(' ')).toMatch(/Only the first 2000 of 3000 rows/);
    } finally {
      if (previousDir === undefined) delete process.env.AEM_LOG_EXTRACT_DIR;
      else process.env.AEM_LOG_EXTRACT_DIR = previousDir;
    }
  });

  test('a failed Cloud Manager tail exits non-zero', () => {
    const binDir = path.join(tempDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeAio = path.join(binDir, 'aio');
    fs.writeFileSync(fakeAio, '#!/bin/sh\necho "ERROR: no IMS context configured" >&2\nexit 3\n');
    fs.chmodSync(fakeAio, 0o755);

    const result = spawnSync(process.execPath, [
      CLI, 'cloudmanager', 'tail',
      '--environmentId', '123', '--service', 'author', '--logName', 'aemerror'
    ], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      encoding: 'utf8',
      timeout: 30000
    });

    expect(result.stdout + result.stderr).toMatch(/Error:/);
    expect(result.status).toBe(1);
  });

  test('a record without a timing token contributes no latency sample', async () => {
    const line = '10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512';
    expect(parseAccessLine(line).responseTime).toBeNull();

    const stillTimed = '10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512 "-" "curl" 42';
    expect(parseAccessLine(stillTimed).responseTime).toBe(42);
  });

  test('a batch source carries the same access aggregates as the single file', async () => {
    const file = path.join(FIXTURES, 'publish_httpdaccess_unknown_status_timing.log');
    const result = await analyzeBatch([file]);

    expect(result.sources).toHaveLength(1);
    const summary = result.sources[0].summary;
    expect(summary.avgResponseTime).toBe(1500);
    expect(summary.p95ResponseTime).toBe(1800);
    expect(summary.slowRequests).toBe(2);
  });

  test('a zone-less ISO error log is detected and parsed', async () => {
    const file = path.join(tempDir, 'author-aemerror.log');
    fs.writeFileSync(file, [
      '2026-03-29T00:00:01.123 *ERROR* com.example.Foo Failed to render',
      '2026-03-29T00:00:02.456 *WARN* com.example.Bar Slow response'
    ].join('\n'));

    const signature = await detectLogSignature(file);
    expect(signature.logType).toBe('error');
    expect(signature.supported).toBe(true);

    const { payload } = await analyzeResolvedLogFile(file);
    expect(payload.summary.totalLines).toBe(2);
    expect(payload.summary.totalErrors).toBe(1);
  });

  test('an unsupported signature reports the counts its reason quotes', async () => {
    const file = path.join(tempDir, 'notes.log');
    fs.writeFileSync(file, [
      '16.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.A] one record',
      'p1', 'p2', 'p3', 'p4'
    ].join('\n'));

    const signature = await detectLogSignature(file);
    const quoted = String(signature.unsupportedReason || '').match(/only (\d+) of (\d+)/);

    expect(signature.supported).toBe(false);
    expect(quoted).not.toBeNull();
    expect(Number(quoted[1])).toBe(signature.matchedLines);
    expect(Number(quoted[2])).toBe(signature.consideredLines);
    expect(signature.matchRatio).toBeCloseTo(signature.matchedLines / signature.consideredLines, 3);
  });
});

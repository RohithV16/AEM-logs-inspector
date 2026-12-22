const fs = require('fs');
const os = require('os');
const path = require('path');

/* Edge cases that are not a dialect of their own but still reach the parser:
   line endings, encoding, framing, calendar boundaries, and the shapes we
   deliberately reject. Without these the behaviour is only implied by whatever
   the last fixture happened to contain. */

const {
  parseLine,
  parseRequestLine,
  parseAccessLine,
  parseDispatcherLine,
  parseHttpdErrorLine,
  parseCDNLine,
  detectLogSignature
} = require('../../src/parser');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');
const { getHourBucket } = require('../../src/services/correlationService');

const ERROR = '05.04.2026 00:00:00.000 [cm-p12345-e67890-aem-author-5795b955bb-6slp7] *ERROR* [sling-default-5] com.example.Foo boom';
const ERROR2 = '05.04.2026 00:00:01.000 [cm-p12345-e67890-aem-author-5795b955bb-6slp7] *WARN* [sling-default-5] com.example.Foo slow';
const REQUEST = '29/Mar/2026:00:05:00 +0000 [1234] -> GET /content/site.html HTTP/1.1 [cm-p12345-e67890-aem-author-5795b955bb-6slp7]';
const RESPONSE = '29/Mar/2026:00:05:00 +0000 [1234] <- 200 text/html 33ms';

describe('log-format edge cases', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-cases-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function write(name, lines, { eol = '\n', bom = false, finalEol = true } = {}) {
    const file = path.join(tempDir, name);
    let body = lines.join(eol);
    if (finalEol) body += eol;
    fs.writeFileSync(file, (bom ? '\uFEFF' : '') + body, 'utf8');
    return file;
  }

  describe('framing and encoding', () => {
    test('CRLF line endings parse like LF', async () => {
      const file = write('crlf_aemerror.log', [ERROR, ERROR2], { eol: '\r\n' });
      const signature = await detectLogSignature(file);
      expect(signature.logType).toBe('error');
      expect(signature.matchRatio).toBe(1);

      const { payload } = await analyzeResolvedLogFile(file);
      expect(payload.summary.totalErrors).toBe(1);
      expect(payload.summary.totalWarnings).toBe(1);
    });

    test('a UTF-8 BOM does not hide the first record', async () => {
      const file = write('bom_aemerror.log', [ERROR, ERROR2], { bom: true });
      const { payload } = await analyzeResolvedLogFile(file);
      expect(payload.summary.totalLines).toBe(2);
      expect(payload.summary.totalErrors).toBe(1);
    });

    test('a file with no trailing newline keeps its last record', async () => {
      const file = write('no_final_eol_aemerror.log', [ERROR, ERROR2], { finalEol: false });
      const { payload } = await analyzeResolvedLogFile(file);
      expect(payload.summary.totalLines).toBe(2);
    });

    test('blank and whitespace-only lines between records are ignored', async () => {
      const file = write('blanks_aemerror.log', [ERROR, '', '   ', ERROR2]);
      const signature = await detectLogSignature(file);
      expect(signature.logType).toBe('error');
      expect(signature.consideredLines).toBe(2);
    });

    test('a unicode message survives intact', async () => {
      const line = '05.04.2026 00:00:00.000 [p1] *ERROR* [t1] com.example.Foo Ünïcode ✓ 日本語 boom';
      const entry = parseLine(line);
      expect(entry.message).toContain('Ünïcode ✓ 日本語');
    });

    test('an 8 KB single line still parses', async () => {
      const payloadText = 'x'.repeat(8000);
      const entry = parseLine(`05.04.2026 00:00:00.000 [p1] *ERROR* [t1] com.example.Foo ${payloadText}`);
      expect(entry).not.toBeNull();
      expect(entry.message.length).toBeGreaterThanOrEqual(8000);
    });
  });

  describe('calendar boundaries', () => {
    test('a leap day is a real date', () => {
      const entry = parseLine('29.02.2024 12:00:00.000 [p1] *ERROR* [t1] com.example.Foo leap');
      expect(entry.timestamp).toBe('29.02.2024 12:00:00.000');
      expect(getHourBucket(entry.timestamp)).toBe('2024-02-29 12');
    });

    test('a CLF stamp inside a DST gap keeps the wall clock it was written with', () => {
      const entry = parseAccessLine('10.0.0.5 - - [29/Mar/2026:02:30:00 +0200] "GET /a HTTP/1.1" 200 12 "-" "curl" 5ms');
      expect(entry).not.toBeNull();
      expect(getHourBucket(entry.rawTimestamp)).toBe('2026-03-29 02');
    });
  });

  describe('dialect details that are easy to lose', () => {
    test('a response line with no matching outbound line is still a request record', () => {
      const entry = parseRequestLine(RESPONSE);
      expect(entry).not.toBeNull();
      expect(entry.type).toBe('response');
    });

    test('a lowercase month name parses', () => {
      expect(parseRequestLine('29/mar/2026:00:05:00 +0000 [1] -> GET /a HTTP/1.1')).not.toBeNull();
    });

    test('the Cloud Management arrow ">" parses like AEM 6.5 "->"', () => {
      expect(parseRequestLine('29/Mar/2026:00:05:00 +0000 [1] > GET /a HTTP/1.1')).not.toBeNull();
    });

    test('HTTP/2 and a request line without a version both parse as access', () => {
      const h2 = parseAccessLine('10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/2" 200 12 "-" "curl" 5ms');
      const bare = parseAccessLine('10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a" 200 12 "-" "curl"');
      expect(h2.httpVersion).toBe('HTTP/2');
      expect(bare.url).toBe('/a');
    });

    test('a unicode URL is preserved', () => {
      const entry = parseAccessLine('10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /content/日本語.html HTTP/1.1" 200 12 "-" "curl"');
      expect(entry.url).toBe('/content/日本語.html');
    });

    test('malformed long access and dispatcher lines are rejected without backtracking', () => {
      const longToken = 'a'.repeat(20000);
      expect(parseAccessLine(`10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 12 "-" "${longToken}`)).toBeNull();
      expect(parseAccessLine(`10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /${longToken} HTTP/1.1" 200 12`)).not.toBeNull();
      expect(parseDispatcherLine(`[29/Mar/2026:00:07:00 +0000] [I] "GET /${longToken} HTTP/1.1" 200 12ms [publishfarm/0]`).url).toBe(`/${longToken}`);
      expect(parseDispatcherLine(`[29/Mar/2026:00:07:00 +0000] [I] "GET /a ${longToken}" 200`).method).toBeNull();
      expect(parseAccessLine('10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 12 "-" "ua" 5ms extra')).toBeNull();
    });

    test('a dispatcher record without a pod bracket parses', () => {
      const entry = parseDispatcherLine('[29/Mar/2026:00:07:00 +0000] [I] "GET /content/x.html" 200 12ms [publishfarm/0] [action miss]');
      expect(entry).not.toBeNull();
      expect(entry.pod).toBe('');
    });

    test('an Apache 2.2 error line (no module, no pid bracket) parses', () => {
      const entry = parseHttpdErrorLine('[Mon Mar 30 09:12:33 2026] [error] [client 10.0.0.9] AH00094: Command line: httpd');
      expect(entry).not.toBeNull();
      expect(entry.clientIp).toBe('10.0.0.9');
      expect(entry.errorCode).toBe('AH00094');
    });

    test('a CDN record with string-typed numbers is coerced, not concatenated', async () => {
      const entry = parseCDNLine('{"timestamp":"2026-03-29T00:00:00+0000","status":"200","method":"GET","url":"/a","cache":"HIT","ttfb":"12","ttlb":"40"}');
      expect(entry).not.toBeNull();
      expect(entry.ttfb).toBe(12);
      expect(entry.ttlb).toBe(40);
      expect(entry.status).toBe(200);

      const sparse = parseCDNLine('{"timestamp":"2026-03-29T00:00:00+0000","status":200}');
      expect(sparse).not.toBeNull();
      expect(sparse.ttfb).toBeNull();

      // Two string-typed rows used to average 6050 ms (0 + "12" + "100" is the
      // string "012100"), so the average is the assertion that matters.
      const file = write('cdn_strings.log', [
        '{"timestamp":"2026-03-29T00:00:00+0000","status":"200","method":"GET","url":"/a","cache":"HIT","ttfb":"12","ttlb":"40"}',
        '{"timestamp":"2026-03-29T00:00:01+0000","status":"200","method":"GET","url":"/b","cache":"HIT","ttfb":"100","ttlb":"200"}'
      ]);
      const { payload } = await analyzeResolvedLogFile(file);
      expect(payload.summary.avgTtfb).toBe(56);
      expect(payload.summary.avgTtlb).toBe(120);
    });
  });

  describe('shapes we reject on purpose', () => {
    // Each of these is a plausible custom LogFormat that no capture justifies
    // yet. They must fail loudly (unsupported + reason), never parse half a file.
    test.each([
      ['single-digit day/month', '5.4.2026 00:00:00.000 [p1] *ERROR* [t1] com.example.Foo x', 'author_aemerror.log'],
      ['access without a bytes column', '10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200', 'publish_httpdaccess.log'],
      ['request without an HTTP version', '29/Mar/2026:00:05:00 +0000 [1] -> GET /a', 'author_aemrequest.log']
    ])('%s is reported unsupported with a reason', async (label, line, fileName) => {
      const file = write(fileName, [line]);
      const signature = await detectLogSignature(file);

      expect(signature.supported).toBe(false);
      expect(signature.unsupportedReason).toMatch(/Unknown log format/);
      await expect(analyzeResolvedLogFile(file)).rejects.toThrow(/Unknown log format/);
    });
  });

  describe('mixed dialects in one file', () => {
    test('every record is parsed, each with its own parser', async () => {
      const file = write('mixed.log', [ERROR, REQUEST, RESPONSE]);
      const signature = await detectLogSignature(file);

      expect(signature.logType).toBe('mixed');
      expect(signature.supported).toBe(true);
      expect(signature.mixedTypes.sort()).toEqual(['error', 'request']);

      const { logType, payload } = await analyzeResolvedLogFile(file);
      expect(logType).toBe('mixed');
      expect(payload.mixedFile).toBe(true);
      expect(payload.summary.totalEvents).toBe(2); // 1 error record + 1 request/response pair
      expect(payload.summary.byType.error.events).toBe(1);
      expect(payload.summary.byType.request.events).toBe(1);
      expect(payload.sources).toHaveLength(2);
    });

    test('three formats in one file all reach the payload', async () => {
      const cdnLine = '{"timestamp":"2026-03-29T00:00:00+0000","status":200,"method":"GET","url":"/c","cache":"HIT"}';
      const file = write('triple.log', [ERROR, REQUEST, RESPONSE, cdnLine]);
      const { payload } = await analyzeResolvedLogFile(file);

      expect(payload.mixedFile).toBe(true);
      expect(Object.keys(payload.summary.byType).filter(t => payload.summary.byType[t].events > 0).sort())
        .toEqual(['cdn', 'error', 'request']);
      expect(payload.summary.totalEvents).toBe(3);
    });

    test('an access line is counted once, not once per HTTP parser', async () => {
      const access = '10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "GET /a HTTP/1.1" 200 12 "-" "curl" 5ms';
      const file = write('request_and_access.log', [REQUEST, RESPONSE, access]);
      const { payload } = await analyzeResolvedLogFile(file);

      expect(payload.summary.byType.request.events).toBe(1);
      expect(payload.summary.byType.access.events).toBe(1);
      expect(payload.summary.totalEvents).toBe(2);
    });

    test('the committed six-format fixture is counted once per record', async () => {
      const { payload } = await analyzeResolvedLogFile(path.join(__dirname, '..', 'fixtures', 'mixed_formats.log'));

      const byType = payload.summary.byType;
      expect(payload.mixedFile).toBe(true);
      expect(Object.keys(byType).filter(type => byType[type].events > 0).sort())
        .toEqual(['access', 'cdn', 'dispatcher', 'error', 'httpderror', 'request']);
      // 1 error record (its stack lines attach) + 1 request/response pair + 4
      // single-line records = 6 records across 6 formats.
      expect(payload.summary.totalEvents).toBe(6);
      expect(payload.sources).toHaveLength(6);
      expect(payload.correlation.summary.totalEvents).toBe(6);
    });

    test('a legacy Apache error record is not also counted as a dispatcher event', async () => {
      /* `[Wed …] [error] [client …]` satisfies the dispatcher shape as well: the
         level is `[A-Za-z]+` and the third bracket is free text. Detection scores
         it as httpderror (case-sensitive, first match wins), but the dispatcher
         stream used to parse it again, so a two-record file reported three
         events and two errors. */
      const { payload } = await analyzeResolvedLogFile(
        path.join(__dirname, '..', 'fixtures', 'mixed_apache_error_and_dispatcher.log')
      );

      expect(payload.mixedFile).toBe(true);
      expect(payload.summary.totalEvents).toBe(2);
      expect(payload.summary.byType.httpderror.events).toBe(1);
      expect(payload.summary.byType.dispatcher.events).toBe(1);
      expect(payload.summary.totalErrors).toBe(1);
    });

    test('a lone foreign record among many does not raise the mixing warning', async () => {
      const many = Array.from({ length: 20 }, (_, i) => `29/Mar/2026:00:${String(i).padStart(2, '0')}:00 +0000 [${i}] -> GET /content/${i}.html HTTP/1.1`);
      const file = write('mostly_request.log', [...many, ERROR]);
      const signature = await detectLogSignature(file);

      expect(signature.logType).toBe('request');
      // 1 of 21 considered lines is under the 10% floor.
      expect(signature.warning).toBe('');
    });
  });
});

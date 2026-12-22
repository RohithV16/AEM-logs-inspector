const {
  parseTimestamp,
  parseLine,
  parseErrorRequestContext,
  parseLogFile,
  parseAllLevels,
  detectLogTypeFromLine,
  detectLogFamilyFromLine,
  getLogTypeFromFileName,
  parseAccessLine,
  createAccessLogStream,
  createAccessLogStreamFromLines,
  detectLogSignature
} = require('../../src/parser');

describe('parser - timestamp parsing', () => {
  test('parseTimestamp parses DD.MM.YYYY HH:MM:SS.mmm format correctly', () => {
    const date = parseTimestamp('29.03.2026 14:30:15.123');
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(2);
    expect(date.getDate()).toBe(29);
    expect(date.getHours()).toBe(14);
    expect(date.getMinutes()).toBe(30);
    expect(date.getSeconds()).toBe(15);
  });

  test('parseTimestamp handles single-digit months correctly', () => {
    const date = parseTimestamp('05.01.2026 00:00:00.000');
    expect(date.getMonth()).toBe(0);
    expect(date.getDate()).toBe(5);
  });

  test('parseTimestamp returns JS Date object for valid input', () => {
    const date = parseTimestamp('01.12.2025 23:59:59.999');
    expect(date instanceof Date).toBe(true);
  });

  test('parseTimestamp handles different times of day', () => {
    const morning = parseTimestamp('01.01.2026 09:00:00.000');
    expect(morning.getHours()).toBe(9);

    const midday = parseTimestamp('01.01.2026 12:00:00.000');
    expect(midday.getHours()).toBe(12);

    const evening = parseTimestamp('01.01.2026 23:59:59.999');
    expect(evening.getHours()).toBe(23);
  });
});

describe('parser - error request context parsing', () => {
  test('parseErrorRequestContext extracts method and path', () => {
    const result = parseErrorRequestContext('208.127.46.120 [1770681547310] GET /editor.html/content/site HTTP/1.1');
    expect(result.httpMethod).toBe('GET');
    expect(result.requestPath).toBe('/editor.html/content/site');
  });

  test('parseErrorRequestContext handles POST requests', () => {
    const result = parseErrorRequestContext('208.127.46.120 [1770681547310] POST /bin/wcmcommand HTTP/1.1');
    expect(result.httpMethod).toBe('POST');
    expect(result.requestPath).toBe('/bin/wcmcommand');
  });

  test('parseErrorRequestContext returns empty for non-HTTP context', () => {
    const result = parseErrorRequestContext('qtp-1');
    expect(result.httpMethod).toBe('');
    expect(result.requestPath).toBe('');
  });

  test('parseErrorRequestContext handles null/undefined', () => {
    expect(parseErrorRequestContext(null)).toEqual({ httpMethod: '', requestPath: '' });
    expect(parseErrorRequestContext(undefined)).toEqual({ httpMethod: '', requestPath: '' });
  });
});

describe('parser - error log line parsing', () => {
  test('parseLine parses valid error log line correctly', () => {
    const entry = parseLine('29.03.2026 14:30:15.123 [qtp-1] *ERROR* [208.127.46.120 [1770681547310] GET /content/site HTTP/1.1] com.example.Logger Something happened');

    expect(entry.timestamp).toBe('29.03.2026 14:30:15.123');
    expect(entry.level).toBe('ERROR');
    expect(entry.logger).toBe('com.example.Logger');
    expect(entry.message).toContain('Something happened');
    expect(entry.httpMethod).toBe('GET');
  });

  test('parseLine handles WARN level', () => {
    const entry = parseLine('29.03.2026 14:30:15.123 [qtp-1] *WARN* [208.127.46.120 [1770681547310] POST /bin/command HTTP/1.1] com.example.Logger Warning message');
    expect(entry.level).toBe('WARN');
    expect(entry.httpMethod).toBe('POST');
  });

  test('parseLine handles DEBUG level', () => {
    const entry = parseLine('29.03.2026 14:30:15.123 [qtp-1] *DEBUG* [208.127.46.120 [1770681547310] GET /content HTTP/1.1] com.example.Logger Debug message');
    expect(entry.level).toBe('DEBUG');
  });

  test('parseLine handles INFO level', () => {
    const entry = parseLine('29.03.2026 14:30:15.123 [qtp-1] *INFO* [208.127.46.120 [1770681547310] GET /content HTTP/1.1] com.example.Logger Info message');
    expect(entry.level).toBe('INFO');
  });

  test('parseLine returns null for invalid format', () => {
    expect(parseLine('not a valid log line')).toBeNull();
    expect(parseLine('')).toBeNull();
    expect(parseLine('random garbage text')).toBeNull();
  });

  test('parseLine extracts http method and path', () => {
    const entry = parseLine('09.02.2026 23:59:07.330 [author-pod-1] *WARN* [208.127.46.120 [1770681547310] GET /content/site/page.html HTTP/1.1] com.example.Logger Something happened');
    expect(entry.httpMethod).toBe('GET');
    expect(entry.requestPath).toBe('/content/site/page.html');
  });
});

describe('parser - multi-line stack trace handling', () => {
  test('parseLogFile only returns ERROR and WARN entries', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-parser-'));
    const tempFile = path.join(tempDir, 'mixed_levels.log');

    const content = [
      '29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Logger] Error message',
      '29.03.2026 14:30:16.123 [qtp-1] *WARN* [com.example.Logger] Warning message',
      '29.03.2026 14:30:17.123 [qtp-1] *INFO* [com.example.Logger] Info message',
      '29.03.2026 14:30:18.123 [qtp-1] *DEBUG* [com.example.Logger] Debug message'
    ].join('\n');

    fs.writeFileSync(tempFile, content, 'utf8');

    const entries = parseLogFile(tempFile);
    fs.rmSync(tempDir, { recursive: true, force: true });

    expect(entries.length).toBe(2);
    expect(entries.every(e => e.level === 'ERROR' || e.level === 'WARN')).toBe(true);
  });

  test('parseLogFile handles empty file', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-parser-'));
    const tempFile = path.join(tempDir, 'empty.log');

    fs.writeFileSync(tempFile, '', 'utf8');

    const entries = parseLogFile(tempFile);
    fs.rmSync(tempDir, { recursive: true, force: true });

    expect(entries).toEqual([]);
  });
});

// Regression: ISSUE-002 — simple logger format where [logger-class] message has no HTTP context
describe('parser - simple logger format (ISSUE-002)', () => {
  test('parseLine extracts logger from bracket in simple format', () => {
    const entry = parseLine('29.03.2026 00:00:00.000 [thread-1] *ERROR* [com.example.Component] Something went wrong');

    expect(entry).not.toBeNull();
    expect(entry.logger).toBe('com.example.Component');
    expect(entry.message).toBe('Something went wrong');
    expect(entry.level).toBe('ERROR');
    expect(entry.thread).toBe('thread-1');
    expect(entry.httpMethod).toBe('');
  });

  test('parseLine accepts a simple logger timestamp without milliseconds', () => {
    const entry = parseLine('29.03.2026 00:00:00 [thread-1] *ERROR* [com.example.Component] Something went wrong');

    expect(entry).not.toBeNull();
    expect(entry.timestamp).toBe('29.03.2026 00:00:00');
    expect(entry.level).toBe('ERROR');
    expect(entry.logger).toBe('com.example.Component');
    expect(entry.message).toBe('Something went wrong');
  });

  test('parseLine handles simple logger with dots in message', () => {
    const entry = parseLine('29.03.2026 00:00:01.000 [thread-1] *WARN* [com.example.Cache] Cache miss for /content/page');

    expect(entry.logger).toBe('com.example.Cache');
    expect(entry.message).toBe('Cache miss for /content/page');
  });

  test('parseLine handles simple logger with short class name', () => {
    const entry = parseLine('29.03.2026 00:00:02.000 [thread-2] *ERROR* [org.apache.sling.SlingServlet] Servlet error');

    expect(entry.logger).toBe('org.apache.sling.SlingServlet');
    expect(entry.message).toBe('Servlet error');
  });

  test('parseLine still handles HTTP context format correctly', () => {
    const entry = parseLine('09.02.2026 23:59:07.330 [author-pod-1] *ERROR* [208.127.46.120 [1770681547310] GET /content/site HTTP/1.1] com.example.Logger Something happened');

    expect(entry.logger).toBe('com.example.Logger');
    expect(entry.message).toBe('Something happened');
    expect(entry.httpMethod).toBe('GET');
    expect(entry.requestPath).toBe('/content/site');
  });

  test('parseLine parses mixed simple and HTTP context lines in same file', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-parser-mixed-'));
    const tempFile = path.join(tempDir, 'mixed.log');
    const content = [
      '29.03.2026 00:00:00.000 [thread-1] *ERROR* [com.example.Component] Something went wrong',
      '09.02.2026 23:59:07.330 [author-pod-1] *ERROR* [208.127.46.120 [1770681547310] GET /content/site HTTP/1.1] com.example.Logger HTTP error',
      '29.03.2026 00:00:01.000 [thread-1] *WARN* [com.example.Cache] Cache miss'
    ].join('\n');

    fs.writeFileSync(tempFile, content, 'utf8');
    const entries = parseLogFile(tempFile);
    fs.rmSync(tempDir, { recursive: true, force: true });

    expect(entries.length).toBe(3);
    expect(entries[0].logger).toBe('com.example.Component');
    expect(entries[0].message).toBe('Something went wrong');
    expect(entries[1].logger).toBe('com.example.Logger');
    expect(entries[1].httpMethod).toBe('GET');
    expect(entries[2].logger).toBe('com.example.Cache');
    expect(entries[2].message).toBe('Cache miss');
  });

  test('parseLine handles logger with inner angle brackets', () => {
    const entry = parseLine('29.03.2026 00:00:00.000 [thread-1] *ERROR* [org.apache.jackrabbit.oak.plugins.index.AsyncIndexUpdate] Async indexer failed');

    expect(entry.logger).toBe('org.apache.jackrabbit.oak.plugins.index.AsyncIndexUpdate');
    expect(entry.message).toBe('Async indexer failed');
  });
});

describe('parser - ISO format support (AEMaaCS)', () => {
  test('parseLine handles ISO-8601 timestamps', () => {
    const entry = parseLine('2026-03-29T14:30:15.123Z *ERROR* com.example.Class Something failed');
    
    expect(entry).not.toBeNull();
    expect(entry.timestamp).toBe('2026-03-29T14:30:15.123Z');
    expect(entry.level).toBe('ERROR');
    expect(entry.logger).toBe('com.example.Class');
    expect(entry.message).toBe('Something failed');
  });

  test('detectLogTypeFromLine correctly identifies ISO error logs', () => {
    const line = '2026-03-29T14:30:15.123Z *ERROR* com.example.Class msg';
    expect(detectLogTypeFromLine(line)).toBe('error');
  });

  test('detectLogTypeFromLine returns null for malformed ISO-like line', () => {
    const line = '2026-03-29 Something *ERROR*';
    expect(detectLogTypeFromLine(line)).toBeNull();
  });
});

describe('parser - access log parsing', () => {
  test('parseAccessLine parses Apache combined format with response time', () => {
    const line = '192.168.1.10 - - [29/Mar/2026:14:30:15 +0000] "GET /content/page.html HTTP/1.1" 200 4521 "https://example.com" "Mozilla/5.0" 150';
    const entry = parseAccessLine(line);

    expect(entry).not.toBeNull();
    expect(entry.type).toBe('access');
    expect(entry.clientIp).toBe('192.168.1.10');
    expect(entry.method).toBe('GET');
    expect(entry.url).toBe('/content/page.html');
    expect(entry.httpVersion).toBe('HTTP/1.1');
    expect(entry.status).toBe(200);
    expect(entry.bytes).toBe(4521);
    expect(entry.referrer).toBe('https://example.com');
    expect(entry.userAgent).toBe('Mozilla/5.0');
    expect(entry.responseTime).toBe(150);
  });

  test('parseAccessLine parses Apache CLF without referrer/user-agent', () => {
    const line = '10.0.0.1 - - [29/Mar/2026:14:30:15 +0000] "POST /bin/query HTTP/1.1" 404 -';
    const entry = parseAccessLine(line);

    expect(entry).not.toBeNull();
    expect(entry.type).toBe('access');
    expect(entry.clientIp).toBe('10.0.0.1');
    expect(entry.method).toBe('POST');
    expect(entry.status).toBe(404);
    expect(entry.bytes).toBe(0);
    expect(entry.referrer).toBe('');
    expect(entry.userAgent).toBe('');
  });

  test('parseAccessLine parses the documented aemaccess line format', () => {
    // Adobe "AEM HTTP Access Logging": pod, client, user, unbracketed timestamp,
    // quoted request, status, bytes, referrer, user agent.
    const line = 'cm-p12345-e67892-aem-author-59555cb5b8-8kgr2 192.168.1.100 example@adobe.com 04/Apr/2026:00:00:06 +0000 "GET /content/site.html HTTP/1.1" 200 4521 "https://ref" "curl/8.0"';
    const entry = parseAccessLine(line);

    expect(entry).not.toBeNull();
    expect(entry.type).toBe('access');
    expect(entry.pod).toBe('cm-p12345-e67892-aem-author-59555cb5b8-8kgr2');
    expect(entry.clientIp).toBe('192.168.1.100');
    expect(entry.user).toBe('example@adobe.com');
    expect(entry.method).toBe('GET');
    expect(entry.url).toBe('/content/site.html');
    expect(entry.httpVersion).toBe('HTTP/1.1');
    expect(entry.status).toBe(200);
    expect(entry.bytes).toBe(4521);
    expect(entry.referrer).toBe('https://ref');
    expect(entry.userAgent).toBe('curl/8.0');
  });

  test('parseAccessLine parses the documented httpdaccess line format', () => {
    // Adobe "Apache HTTPD Web Server Access Log": pod, "-", "-", unbracketed ts.
    const line = 'cm-p12345-e67894-aem-publish-b86c6b466-qpfvp - - 17/Jul/2020:09:14:41 +0000 "GET /content/a.html HTTP/1.1" 200 715 "-" "Mozilla/5.0"';
    const entry = parseAccessLine(line);

    expect(entry).not.toBeNull();
    expect(entry.pod).toBe('cm-p12345-e67894-aem-publish-b86c6b466-qpfvp');
    expect(entry.clientIp).toBe('');
    expect(entry.user).toBe('');
    expect(entry.status).toBe(200);
    expect(entry.bytes).toBe(715);
    expect(entry.parsedTimestamp.toISOString()).toBe('2020-07-17T09:14:41.000Z');
  });

  test('createAccessLogStreamFromLines streams access log entries', async () => {
    const lines = [
      '192.168.1.10 - - [29/Mar/2026:14:30:15 +0000] "GET /a.html HTTP/1.1" 200 100',
      '192.168.1.11 - - [29/Mar/2026:14:30:16 +0000] "GET /b.html HTTP/1.1" 404 200'
    ];
    async function* gen() {
      for (const l of lines) yield l;
    }

    const stream = createAccessLogStreamFromLines(gen());
    const results = [];
    for await (const entry of stream) {
      results.push(entry);
    }

    expect(results.length).toBe(2);
    expect(results[0].url).toBe('/a.html');
    expect(results[1].url).toBe('/b.html');
  });
});

describe('parser - filename, family, and type detection', () => {
  test('getLogTypeFromFileName prioritizes dispatcher and httpderror', () => {
    expect(getLogTypeFromFileName('dispatcher_aemdispatcher_2026-04-04.log')).toBe('dispatcher');
    expect(getLogTypeFromFileName('dispatcher.log')).toBe('dispatcher');
    expect(getLogTypeFromFileName('cm-p12345-e67890-dispatcher-httpderror-2026-04-04.log')).toBe('httpderror');
    expect(getLogTypeFromFileName('httpd_error.log')).toBe('httpderror');
    expect(getLogTypeFromFileName('error_log')).toBe('httpderror');
    expect(getLogTypeFromFileName('dispatcher_httpdaccess_2026-04-04.log')).toBe('access');
    expect(getLogTypeFromFileName('author_aemaccess_2026-04-04.log')).toBe('access');
    expect(getLogTypeFromFileName('access.log')).toBe('access');
    expect(getLogTypeFromFileName('author_aemerror_2026-04-04.log')).toBe('error');
    expect(getLogTypeFromFileName('error.log')).toBe('error');
    expect(getLogTypeFromFileName('author_aemrequest_2026-04-04.log')).toBe('request');
    expect(getLogTypeFromFileName('request.log')).toBe('request');
    expect(getLogTypeFromFileName('author_cdn_2026-04-04.log')).toBe('cdn');
  });

  test('detectLogFamilyFromLine identifies all families', () => {
    expect(detectLogFamilyFromLine('[Sun Oct 24 07:15:23 2026] [D] [pid 1234] msg')).toBe('aem-dispatcher');
    expect(detectLogFamilyFromLine('[Fri Mar 29 14:30:15 2026] [proxy:error] [pid 1234:tid 5678] AH00898: err')).toBe('httpd-error');
    expect(detectLogFamilyFromLine('cm-p12345-e67892-aem-author-59555cb5b8-8kgr2 - example@adobe.com 30/Apr/2020:17:37:14 +0000 "GET /test HTTP/1.1" 200 100 "-" "curl"')).toBe('aem-access');
    expect(detectLogFamilyFromLine('192.168.1.1 - - [29/Mar/2026:14:30:15 +0000] "GET /test HTTP/1.1" 200 100')).toBe('apache-access');
    expect(detectLogFamilyFromLine('04/Apr/2026:00:00:06 +0000 [17980] -> GET /test HTTP/1.1 [pod]')).toBe('aem-request');
    expect(detectLogFamilyFromLine('29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Logger] msg')).toBe('aem-error');
    expect(detectLogFamilyFromLine('{"timestamp":"2026-04-04T00:00:00Z","status":200}')).toBe('cdn-json');
  });

  test('detectLogTypeFromLine matches new log types', () => {
    expect(detectLogTypeFromLine('[Sun Oct 24 07:15:23 2026] [D] [pid 1234] msg')).toBe('dispatcher');
    expect(detectLogTypeFromLine('[Fri Mar 29 14:30:15 2026] [proxy:error] [pid 1234:tid 5678] AH00898: err')).toBe('httpderror');
    expect(detectLogTypeFromLine('192.168.1.1 - - [29/Mar/2026:14:30:15 +0000] "GET /test HTTP/1.1" 200 100')).toBe('access');
    expect(detectLogTypeFromLine('cm-p12345-e67892-aem-author-59555cb5b8-8kgr2 - example@adobe.com 30/Apr/2020:17:37:14 +0000 "GET /test HTTP/1.1" 200 100 "-" "curl"')).toBe('access');
  });

  test('detectLogSignature detects signatures from file content', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sig-test-'));

    const dispFile = path.join(tempDir, 'custom_log.log');
    fs.writeFileSync(dispFile, '[Sun Oct 24 07:15:23 2026] [D] [pid 1234] msg\n', 'utf8');
    const dispSig = await detectLogSignature(dispFile);
    expect(dispSig.logType).toBe('dispatcher');
    expect(dispSig.logFamily).toBe('aem-dispatcher');

    const httpdFile = path.join(tempDir, 'custom_httpd.log');
    fs.writeFileSync(httpdFile, '[Fri Mar 29 14:30:15 2026] [proxy:error] [pid 1234:tid 5678] AH00898: err\n', 'utf8');
    const httpdSig = await detectLogSignature(httpdFile);
    expect(httpdSig.logType).toBe('httpderror');
    expect(httpdSig.logFamily).toBe('httpd-error');

    const accessFile = path.join(tempDir, 'custom_access.log');
    fs.writeFileSync(accessFile, '192.168.1.1 - - [29/Mar/2026:14:30:15 +0000] "GET /test HTTP/1.1" 200 100\n', 'utf8');
    const accessSig = await detectLogSignature(accessFile);
    expect(accessSig.logType).toBe('access');
    expect(accessSig.logFamily).toBe('apache-access');

    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});


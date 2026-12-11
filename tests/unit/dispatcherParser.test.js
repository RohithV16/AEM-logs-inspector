const {
  parseDispatcherLine,
  parseDispatcherTimestamp,
  createDispatcherLogStream,
  createDispatcherLogStreamFromLines
} = require('../../src/parser');
const fs = require('fs');
const os = require('os');
const path = require('path');

describe('Dispatcher Log Parser - Timestamps', () => {
  test('parses standard dispatcher timestamp', () => {
    const ts = 'Sun Oct 24 07:15:23 2026';
    const date = parseDispatcherTimestamp(ts);
    expect(date).toBeInstanceOf(Date);
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(9); // October is month 9 (0-indexed)
    expect(date.getDate()).toBe(24);
    expect(date.getHours()).toBe(7);
    expect(date.getMinutes()).toBe(15);
    expect(date.getSeconds()).toBe(23);
  });

  test('parses timestamp with single-digit day', () => {
    const ts = 'Wed Apr 5 14:02:10 2026';
    const date = parseDispatcherTimestamp(ts);
    expect(date).toBeInstanceOf(Date);
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(3); // April
    expect(date.getDate()).toBe(5);
  });

  test('returns null for invalid timestamp', () => {
    expect(parseDispatcherTimestamp('invalid-date')).toBeNull();
    expect(parseDispatcherTimestamp(null)).toBeNull();
  });
});

describe('Dispatcher Log Parser - parseDispatcherLine', () => {
  test('parses line with pid and tid and maps log levels', () => {
    const debugLine = '[Sun Oct 24 07:15:23 2026] [D] [pid 1234 (tid 5678)] Debug message here';
    const parsedDebug = parseDispatcherLine(debugLine);
    expect(parsedDebug).not.toBeNull();
    expect(parsedDebug.type).toBe('dispatcher');
    expect(parsedDebug.level).toBe('DEBUG');
    expect(parsedDebug.pid).toBe(1234);
    expect(parsedDebug.tid).toBe(5678);
    expect(parsedDebug.message).toBe('Debug message here');
    expect(parsedDebug.timestamp).toBe('Sun Oct 24 07:15:23 2026');
    expect(parsedDebug.parsedTimestamp).toBeInstanceOf(Date);

    const infoLine = '[Sun Oct 24 07:15:24 2026] [I] [pid 1234 (tid 5678)] Info message';
    expect(parseDispatcherLine(infoLine).level).toBe('INFO');

    const warnLine = '[Sun Oct 24 07:15:25 2026] [W] [pid 1234 (tid 5678)] Warn message';
    expect(parseDispatcherLine(warnLine).level).toBe('WARN');

    const errorLine = '[Sun Oct 24 07:15:26 2026] [E] [pid 1234 (tid 5678)] Error message';
    expect(parseDispatcherLine(errorLine).level).toBe('ERROR');
  });

  test('parses line with pid only (no tid)', () => {
    const line = '[Sun Oct 24 07:15:23 2026] [I] [pid 9876] Process started';
    const parsed = parseDispatcherLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed.pid).toBe(9876);
    expect(parsed.tid).toBeNull();
    expect(parsed.level).toBe('INFO');
  });

  test('parses filter evaluation lines (ALLOW and BLOCK)', () => {
    const allowLine = '[Sun Oct 24 07:15:23 2026] [D] [pid 1234 (tid 5678)] Filter /content/geometrixx/en.html: ALLOW';
    const parsedAllow = parseDispatcherLine(allowLine);
    expect(parsedAllow).not.toBeNull();
    expect(parsedAllow.filterPath).toBe('/content/geometrixx/en.html');
    expect(parsedAllow.filterAction).toBe('ALLOW');
    expect(parsedAllow.action).toBe('ALLOW');

    const blockLine = '[Sun Oct 24 07:15:24 2026] [D] [pid 1234 (tid 5678)] Filter /system/console: BLOCK';
    const parsedBlock = parseDispatcherLine(blockLine);
    expect(parsedBlock).not.toBeNull();
    expect(parsedBlock.filterPath).toBe('/system/console');
    expect(parsedBlock.filterAction).toBe('BLOCK');
    expect(parsedBlock.action).toBe('BLOCK');
  });

  test('parses full request line with farm, renderer, cache status, contentType, and timing', () => {
    const line = '[Sun Oct 24 07:15:23 2026] [I] [pid 1234 (tid 5678)] "GET /content/dam/logo.png HTTP/1.1" HIT image/png 15ms [publishfarm/renderer0]';
    const parsed = parseDispatcherLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed.method).toBe('GET');
    expect(parsed.url).toBe('/content/dam/logo.png');
    expect(parsed.httpVersion).toBe('HTTP/1.1');
    expect(parsed.cache).toBe('HIT');
    expect(parsed.cacheStatus).toBe('HIT');
    expect(parsed.contentType).toBe('image/png');
    expect(parsed.responseTime).toBe(15);
    expect(parsed.farm).toBe('publishfarm');
    expect(parsed.renderer).toBe('renderer0');
  });

  test('parses request line with un-cached request and dash placeholders', () => {
    const line = '[Sun Oct 24 07:15:23 2026] [I] [pid 1234 (tid 5678)] "POST /bin/submit HTTP/1.1" - - 120ms [publishfarm/-]';
    const parsed = parseDispatcherLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed.method).toBe('POST');
    expect(parsed.url).toBe('/bin/submit');
    expect(parsed.httpVersion).toBe('HTTP/1.1');
    expect(parsed.cache).toBe('-');
    expect(parsed.responseTime).toBe(120);
    expect(parsed.farm).toBe('publishfarm');
    expect(parsed.renderer).toBe('-');
  });

  test('parses cache operation: touching statfile', () => {
    const line = '[Sun Oct 24 07:15:23 2026] [D] [pid 1234 (tid 5678)] touching statfile /mnt/var/www/html/.stat';
    const parsed = parseDispatcherLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed.action).toBe('touch');
    expect(parsed.url).toBe('/mnt/var/www/html/.stat');
  });

  test('parses cache operation: purging path', () => {
    const line = '[Sun Oct 24 07:15:23 2026] [D] [pid 1234 (tid 5678)] purging /content/site/en';
    const parsed = parseDispatcherLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed.action).toBe('purge');
    expect(parsed.url).toBe('/content/site/en');
  });

  test('parses cache operation: cache file not found', () => {
    const line = '[Sun Oct 24 07:15:23 2026] [D] [pid 1234 (tid 5678)] cache file /mnt/var/www/html/cache.html not found';
    const parsed = parseDispatcherLine(line);
    expect(parsed).not.toBeNull();
    expect(parsed.action).toBe('not found');
    expect(parsed.url).toBe('/mnt/var/www/html/cache.html');
  });

  test('returns null for non-dispatcher lines', () => {
    expect(parseDispatcherLine('29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Logger] Something')).toBeNull();
    expect(parseDispatcherLine('')).toBeNull();
    expect(parseDispatcherLine(null)).toBeNull();
  });
});

describe('Dispatcher Log Parser - Streaming', () => {
  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'disp-stream-'));
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('streams lines via createDispatcherLogStreamFromLines', async () => {
    const lines = [
      '[Sun Oct 24 07:15:23 2026] [D] [pid 1234 (tid 5678)] Filter /content/test.html: ALLOW',
      '[Sun Oct 24 07:15:24 2026] [I] [pid 1234 (tid 5678)] "GET /content/test.html HTTP/1.1" HIT text/html 10ms [farm1/ren1]'
    ];
    async function* gen() {
      for (const l of lines) yield l;
    }

    const stream = createDispatcherLogStreamFromLines(gen());
    const results = [];
    for await (const entry of stream) {
      results.push(entry);
    }

    expect(results.length).toBe(2);
    expect(results[0].filterAction).toBe('ALLOW');
    expect(results[1].method).toBe('GET');
  });

  test('streams lines from file via createDispatcherLogStream', async () => {
    const filePath = path.join(tempDir, 'dispatcher.log');
    const content = [
      '[Sun Oct 24 07:15:23 2026] [W] [pid 100] Some warning',
      '[Sun Oct 24 07:15:24 2026] [E] [pid 100] Some error'
    ].join('\n');
    fs.writeFileSync(filePath, content, 'utf8');

    const stream = createDispatcherLogStream(filePath);
    const results = [];
    for await (const entry of stream) {
      results.push(entry);
    }

    expect(results.length).toBe(2);
    expect(results[0].level).toBe('WARN');
    expect(results[1].level).toBe('ERROR');
  });
});

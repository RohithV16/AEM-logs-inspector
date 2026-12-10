const {
  parseHttpdErrorLine,
  parseHttpdErrorTimestamp,
  createHttpdErrorLogStream,
  createHttpdErrorLogStreamFromLines
} = require('../../src/parser');
const fs = require('fs');
const os = require('os');
const path = require('path');

describe('HTTPD Error Log Parser - Timestamps', () => {
  test('parses timestamp with microseconds', () => {
    const ts = 'Fri Mar 29 14:30:15.123456 2026';
    const date = parseHttpdErrorTimestamp(ts);
    expect(date).toBeInstanceOf(Date);
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(2); // March
    expect(date.getDate()).toBe(29);
    expect(date.getHours()).toBe(14);
    expect(date.getMinutes()).toBe(30);
    expect(date.getSeconds()).toBe(15);
    expect(date.getMilliseconds()).toBe(123);
  });

  test('parses timestamp without microseconds', () => {
    const ts = 'Fri Mar 29 14:30:15 2026';
    const date = parseHttpdErrorTimestamp(ts);
    expect(date).toBeInstanceOf(Date);
    expect(date.getFullYear()).toBe(2026);
    expect(date.getSeconds()).toBe(15);
  });

  test('returns null for invalid timestamp', () => {
    expect(parseHttpdErrorTimestamp('invalid')).toBeNull();
    expect(parseHttpdErrorTimestamp(null)).toBeNull();
  });
});

describe('HTTPD Error Log Parser - parseHttpdErrorLine', () => {
  test('parses standard Apache 2.4 error line with module, level, client IP, AH code', () => {
    const line = '[Fri Mar 29 14:30:15.123456 2026] [proxy:error] [pid 1234:tid 5678] [client 192.168.1.1:52123] AH00898: DNS lookup failure for backend.example.com';
    const parsed = parseHttpdErrorLine(line);

    expect(parsed).not.toBeNull();
    expect(parsed.timestamp).toBe('Fri Mar 29 14:30:15.123456 2026');
    expect(parsed.parsedTimestamp).toBeInstanceOf(Date);
    expect(parsed.module).toBe('proxy');
    expect(parsed.level).toBe('error');
    expect(parsed.pid).toBe(1234);
    expect(parsed.tid).toBe(5678);
    expect(parsed.clientIp).toBe('192.168.1.1');
    expect(parsed.clientPort).toBe(52123);
    expect(parsed.errorCode).toBe('AH00898');
    expect(parsed.message).toBe('DNS lookup failure for backend.example.com');
    expect(parsed.rawLine).toBe(line);
  });

  test('parses IPv6 client address with port correctly', () => {
    const line = '[Fri Mar 29 14:30:15.123456 2026] [proxy:error] [pid 1234:tid 5678] [client [2001:db8::1]:52123] AH00898: Error from IPv6 client';
    const parsed = parseHttpdErrorLine(line);

    expect(parsed).not.toBeNull();
    expect(parsed.clientIp).toBe('2001:db8::1');
    expect(parsed.clientPort).toBe(52123);
    expect(parsed.errorCode).toBe('AH00898');
    expect(parsed.message).toBe('Error from IPv6 client');
  });

  test('parses unbracketed IPv6 client address correctly', () => {
    const line = '[Fri Mar 29 14:30:15.123456 2026] [ssl:warn] [pid 1234:tid 5678] [client 2001:db8::1] AH02042: HTTP request over SSL';
    const parsed = parseHttpdErrorLine(line);

    expect(parsed).not.toBeNull();
    expect(parsed.clientIp).toBe('2001:db8::1');
    expect(parsed.clientPort).toBeNull();
    expect(parsed.errorCode).toBe('AH02042');
  });

  test('parses various modules and log levels (e.g. ssl:warn, core:notice, mpm_event:info)', () => {
    const sslLine = '[Fri Mar 29 14:30:15 2026] [ssl:warn] [pid 1234:tid 5678] [client 10.0.0.1:443] AH01909: RSA certificate is configured';
    const parsedSsl = parseHttpdErrorLine(sslLine);
    expect(parsedSsl.module).toBe('ssl');
    expect(parsedSsl.level).toBe('warn');
    expect(parsedSsl.errorCode).toBe('AH01909');

    const coreLine = '[Fri Mar 29 14:30:15 2026] [core:notice] [pid 1234:tid 5678] AH00094: Command line: httpd -D FOREGROUND';
    const parsedCore = parseHttpdErrorLine(coreLine);
    expect(parsedCore.module).toBe('core');
    expect(parsedCore.level).toBe('notice');
    expect(parsedCore.clientIp).toBeNull();

    const authzLine = '[Fri Mar 29 14:30:15 2026] [authz_core:debug] [pid 1234:tid 5678] [client 192.168.1.50:50123] AH01626: authorization result of Require all granted: granted';
    const parsedAuthz = parseHttpdErrorLine(authzLine);
    expect(parsedAuthz.module).toBe('authz_core');
    expect(parsedAuthz.level).toBe('debug');
    expect(parsedAuthz.errorCode).toBe('AH01626');
  });

  test('parses line without client IP (e.g. mpm startup/shutdown notice)', () => {
    const line = '[Fri Mar 29 14:30:15 2026] [mpm_event:notice] [pid 100:tid 200] AH00489: Apache/2.4.58 configured -- resuming normal operations';
    const parsed = parseHttpdErrorLine(line);

    expect(parsed).not.toBeNull();
    expect(parsed.module).toBe('mpm_event');
    expect(parsed.level).toBe('notice');
    expect(parsed.clientIp).toBeNull();
    expect(parsed.errorCode).toBe('AH00489');
    expect(parsed.message).toBe('Apache/2.4.58 configured -- resuming normal operations');
  });

  test('parses line without error code', () => {
    const line = '[Fri Mar 29 14:30:15 2026] [core:error] [pid 1234:tid 5678] [client 192.168.1.1:52123] Generic custom error occurred without AH code';
    const parsed = parseHttpdErrorLine(line);

    expect(parsed).not.toBeNull();
    expect(parsed.errorCode).toBeNull();
    expect(parsed.message).toBe('Generic custom error occurred without AH code');
  });

  test('parses the Apache 2.2 error shape (no module prefix, no pid bracket)', () => {
    const line = '[Wed Oct 11 14:32:52 2000] [error] [client 127.0.0.1] client denied by server configuration: /export/home/live/ap/htdocs/test';
    const parsed = parseHttpdErrorLine(line);

    expect(parsed).not.toBeNull();
    expect(parsed.module).toBeNull();
    expect(parsed.level).toBe('error');
    expect(parsed.pid).toBeNull();
    expect(parsed.tid).toBeNull();
    expect(parsed.clientIp).toBe('127.0.0.1');
    expect(parsed.pod).toBe('');
    expect(parsed.message).toBe('client denied by server configuration: /export/home/live/ap/htdocs/test');
  });

  test('returns null for non-httpd error lines', () => {
    expect(parseHttpdErrorLine('29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Logger] Test')).toBeNull();
    expect(parseHttpdErrorLine('[Sun Oct 24 07:15:23 2026] [D] [pid 1234] Dispatcher log')).toBeNull();
    expect(parseHttpdErrorLine('')).toBeNull();
    expect(parseHttpdErrorLine(null)).toBeNull();
  });
});

describe('HTTPD Error Log Parser - Streaming', () => {
  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'httpd-stream-'));
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('streams lines via createHttpdErrorLogStreamFromLines', async () => {
    const lines = [
      '[Fri Mar 29 14:30:15 2026] [proxy:error] [pid 1:tid 2] [client 1.2.3.4:5] AH00898: Error 1',
      '[Fri Mar 29 14:30:16 2026] [core:warn] [pid 1:tid 2] AH00001: Warning 2'
    ];
    async function* gen() {
      for (const l of lines) yield l;
    }

    const stream = createHttpdErrorLogStreamFromLines(gen());
    const results = [];
    for await (const entry of stream) {
      results.push(entry);
    }

    expect(results.length).toBe(2);
    expect(results[0].errorCode).toBe('AH00898');
    expect(results[1].module).toBe('core');
  });

  test('streams lines from file via createHttpdErrorLogStream', async () => {
    const filePath = path.join(tempDir, 'httpd_error.log');
    const content = [
      '[Fri Mar 29 14:30:15 2026] [proxy:error] [pid 1:tid 2] [client 1.2.3.4:5] AH00898: Error 1',
      '[Fri Mar 29 14:30:16 2026] [core:warn] [pid 1:tid 2] AH00001: Warning 2'
    ].join('\n');
    fs.writeFileSync(filePath, content, 'utf8');

    const stream = createHttpdErrorLogStream(filePath);
    const results = [];
    for await (const entry of stream) {
      results.push(entry);
    }

    expect(results.length).toBe(2);
  });
});

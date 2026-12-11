const path = require('path');
const { detectLogTypeFromLine, detectLogFamilyFromLine } = require('../../src/parser');
const { normalizeTailEntry } = require('../../src/tailer');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');

const fixture = name => path.join(__dirname, '..', 'fixtures', name);

// Apache 2.2 error records. They share the dispatcher shape — bracket around the
// classic timestamp, a bracketed token, then a message — so the first-line
// detector has to claim them before the dispatcher parser, exactly as
// scoreLogFamilies does (§3 step 2 of LOG-TYPES.md).
const LEGACY_ERROR_LINE = '[Wed Oct 11 14:32:52 2000] [error] [client 127.0.0.1] client denied by server configuration: /export/home/live/ap/htdocs/test';
const LEGACY_NO_CLIENT = '[Wed Oct 11 14:32:53 2000] [warn] pid file /var/run/httpd.pid overwritten -- Unclean shutdown of previous Apache run?';
const LEGACY_MICROS = '[Wed Oct 11 14:32:54.123456 2000] [notice] caught SIGTERM, shutting down';

describe('Apache 2.2 error lines are httpderror, not dispatcher', () => {
  test('detectLogTypeFromLine claims the Apache 2.2 shape', () => {
    expect(detectLogTypeFromLine(LEGACY_ERROR_LINE)).toBe('httpderror');
    expect(detectLogTypeFromLine(LEGACY_NO_CLIENT)).toBe('httpderror');
    expect(detectLogTypeFromLine(LEGACY_MICROS)).toBe('httpderror');
  });

  test('detectLogFamilyFromLine agrees with the type', () => {
    expect(detectLogFamilyFromLine(LEGACY_ERROR_LINE)).toBe('httpd-error');
    expect(detectLogFamilyFromLine(LEGACY_NO_CLIENT)).toBe('httpd-error');
    expect(detectLogFamilyFromLine(LEGACY_MICROS)).toBe('httpd-error');
  });

  test('a real dispatcher record still detects as dispatcher', () => {
    expect(detectLogTypeFromLine('[Sun Oct 24 07:15:23 2026] [D] [pid 1234] msg')).toBe('dispatcher');
    expect(detectLogFamilyFromLine('[Sun Oct 24 07:15:23 2026] [D] [pid 1234] msg')).toBe('aem-dispatcher');
  });

  test('the tail entry carries clientIp, not a fabricated pod', () => {
    const entry = normalizeTailEntry(LEGACY_ERROR_LINE);
    expect(entry.logType).toBe('httpderror');
    expect(entry.clientIp).toBe('127.0.0.1');
    expect(entry.pod).toBe('');
    expect(entry.level).toBe('error');
  });

  test('analyzing the 2.2 fixture yields httpderror rows with their client IPs', async () => {
    const { payload } = await analyzeResolvedLogFile(fixture('apache_error_legacy_2_2.log'));
    expect(payload.logType).toBe('httpderror');
    expect(payload.logFamily).toBe('httpd-error');
    expect(payload.summary.totalEntries).toBe(4);
    expect(payload.summary.totalErrors).toBe(2);
    expect(payload.results.slice(0, 2).map(entry => entry.clientIp)).toEqual(['127.0.0.1', '10.1.2.3']);
    expect(payload.results.every(entry => entry.type === 'httpderror')).toBe(true);
    expect(payload.results.some(entry => /^client\b/.test(String(entry.pod || '')))).toBe(false);
  });
});

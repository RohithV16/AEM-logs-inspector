const fs = require('fs');
const path = require('path');
const { parseAccessLine } = require('../../src/parser');
const { buildRequestFilter, analyzeRequestLog } = require('../../src/services/requestLogService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

describe('access log precision', () => {
  test('microsecond timings are converted to milliseconds', () => {
    const entry = parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512 "-" "curl" 8us');
    expect(entry.responseTime).toBeCloseTo(0.008, 3);
  });

  test('millisecond and second suffixes are honoured', () => {
    expect(parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512 "-" "curl" 15ms').responseTime).toBe(15);
    expect(parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512 "-" "curl" 2s').responseTime).toBe(2000);
  });

  test('a bare number stays milliseconds (CLF custom format)', () => {
    expect(parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512').responseTime).toBe(0);
    expect(parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512 "-" "curl" 42').responseTime).toBe(42);
  });

  test('X-Forwarded-For chains keep the left-most client and the hops', () => {
    const entry = parseAccessLine('10.0.0.6, 172.16.0.9, 172.16.0.10 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512');
    expect(entry.clientIp).toBe('10.0.0.6');
    expect(entry.forwardedFor).toEqual(['10.0.0.6', '172.16.0.9', '172.16.0.10']);
  });

  test('a single client has no forwarded chain', () => {
    const entry = parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512');
    expect(entry.clientIp).toBe('10.0.0.6');
    expect(entry.forwardedFor).toEqual([]);
  });

  test('client IP filtering works on access entries', () => {
    const entry = parseAccessLine('10.0.0.7 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512');
    expect(buildRequestFilter({ clientIp: '10.0.0.7' })(entry)).toBe(true);
    expect(buildRequestFilter({ clientIp: '10.0.0.8' })(entry)).toBe(false);
  });

  test('AEM access log analysis exposes client IPs and byte totals', async () => {
    const result = await analyzeRequestLog(path.join(FIXTURES, 'author_aemaccess.log'));
    expect(result.summary.totalRequests).toBe(2);
    expect(result.summary.totalBytes).toBe(1269);
    expect(result.filterOptions.clientIps).toEqual(['10.0.0.7']);
  });

  test('an unknown status ("-") degrades to null instead of dropping the line', () => {
    const entry = parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" - 0 "-" "Zabbix"');
    expect(entry).not.toBeNull();
    expect(entry.status).toBeNull();
    expect(entry.url).toBe('/a');
  });

  test('escaped quotes inside a quoted field are unescaped, not dropped', () => {
    const entry = parseAccessLine('10.0.0.6 - - [29/Mar/2026:00:00:01 +0000] "GET /a HTTP/1.1" 200 512 "-" "Mozilla/5.0 \\"Compatibility\\" Agent"');
    expect(entry.userAgent).toBe('Mozilla/5.0 "Compatibility" Agent');
  });

  test('httpd access lines with "-" status and escaped quotes are analysed, not rejected', async () => {
    const result = await analyzeRequestLog(path.join(FIXTURES, 'publish_httpdaccess_unknown_status.log'));
    expect(result.summary.totalRequests).toBe(2);
    expect(result.summary.totalBytes).toBe(512);
    expect(result.filterOptions.statuses).toEqual([200]);
  });

  test('latency is summarised even when the status is unknown', async () => {
    const result = await analyzeRequestLog(path.join(FIXTURES, 'publish_httpdaccess_unknown_status_timing.log'));
    expect(result.summary.totalRequests).toBe(2);
    // 1200ms and 1800ms: the status "-" must not erase the timing.
    expect(result.summary.avgResponseTime).toBe(1500);
    expect(result.summary.p95ResponseTime).toBe(1800);
    expect(result.summary.slowRequests).toBe(2);
    expect(result.timeline['2020-07-17T09:'].slow).toBe(2);
  });

  test('httpd access log with pod prefix and XFF is analysed, not skipped', async () => {
    const result = await analyzeRequestLog(path.join(FIXTURES, 'publish_httpdaccess.log'));
    expect(result.summary.totalRequests).toBe(2);
    // The Cloud Manager line carries the pod and no client; the on-prem line carries the chain.
    expect(result.filterOptions.clientIps).toEqual(['10.0.0.6']);
  });

  test('a "-" request column (408/400 on a dropped connection) is a record, not a parse failure', async () => {
    const entry = parseAccessLine('10.0.0.5 - - [29/Mar/2026:00:00:00 +0000] "-" 408 -');
    expect(entry).not.toBeNull();
    expect(entry.method).toBe('');
    expect(entry.url).toBe('');
    expect(entry.status).toBe(408);
    expect(entry.bytes).toBe(0);

    const result = await analyzeRequestLog(path.join(FIXTURES, 'publish_httpdaccess_empty_request.log'));
    expect(result.summary.totalRequests).toBe(4);
    expect(result.filterOptions.statuses).toEqual([200, 400, 408]);
    // Only the one complete request contributes a URL.
    expect(result.results).toEqual([{ url: '/content/site.html', count: 1 }]);
  });
});

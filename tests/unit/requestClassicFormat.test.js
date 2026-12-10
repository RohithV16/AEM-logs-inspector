const path = require('path');
const { detectLogSignature, parseRequestLine } = require('../../src/parser');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const CLASSIC = path.join(FIXTURES, 'author_aemrequest_2009.log');

// AEM 6.5 request.log has no trailing [cm-p…] pod (issue #20).
describe('classic AEM request.log without the Cloud Manager pod', () => {
  test('the file is detected as request by content', async () => {
    const signature = await detectLogSignature(CLASSIC);
    expect(signature.logType).toBe('request');
    expect(signature.supported).toBe(true);
    expect(signature.matchRatio).toBe(1);
  });

  test('request and response lines parse with an empty pod', () => {
    const outbound = parseRequestLine('31/Mar/2009:11:32:57 +0200 [379] -> GET /path/x HTTP/1.1');
    expect(outbound).toMatchObject({
      type: 'request',
      threadId: '379',
      method: 'GET',
      url: '/path/x',
      httpVersion: 'HTTP/1.1',
      pod: ''
    });

    const inbound = parseRequestLine('31/Mar/2009:11:32:57 +0200 [379] <- 200 text/html 33ms');
    expect(inbound).toMatchObject({
      type: 'response',
      status: 200,
      contentType: 'text/html',
      responseTime: 33,
      pod: ''
    });
  });

  test('the Cloud Manager pod form still parses', () => {
    const entry = parseRequestLine('29/Mar/2026:00:00:00 +0000 [1] -> GET /content/site.html HTTP/1.1 [cm-p167805-e1796674-aem-author-5795b955bb-6slp7]');
    expect(entry.pod).toBe('cm-p167805-e1796674-aem-author-5795b955bb-6slp7');
    expect(entry.url).toBe('/content/site.html');
  });

  test('analysis reports both requests and the response timing', async () => {
    const { logType, payload } = await analyzeResolvedLogFile(CLASSIC);
    expect(logType).toBe('request');
    expect(payload.summary.totalRequests).toBe(2);
    expect(payload.summary.avgResponseTime).toBe(33);
    expect(payload.summary.p95ResponseTime).toBe(33);
    expect(payload.results.map(row => row.url).sort()).toEqual(['/path/x', '/path/y']);
  });

  test('the Cloud Service arrow spelling (`>` / `<`) parses', async () => {
    const cs = path.join(FIXTURES, 'author_aemrequest_cs.log');
    const signature = await detectLogSignature(cs);
    expect(signature.logType).toBe('request');

    const { logType, payload } = await analyzeResolvedLogFile(cs);
    expect(logType).toBe('request');
    expect(payload.summary.totalRequests).toBe(2);
    expect(payload.summary.avgResponseTime).toBe(374);
  });

  test('the README request-log example is parseable', () => {
    // README.md "AEM Request Logs" example — the docs must show a line the parser accepts.
    const lines = [
      '16/Mar/2026:14:30:15 +0000 [1234] -> GET /content/page.html HTTP/1.1',
      '16/Mar/2026:14:30:15 +0000 [1234] <- 200 text/html 33ms'
    ];
    expect(parseRequestLine(lines[0])).not.toBeNull();
    expect(parseRequestLine(lines[1])).not.toBeNull();
  });
});

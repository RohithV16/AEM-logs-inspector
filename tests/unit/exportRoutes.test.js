const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const createExportRouter = require('../../src/routes/export');
const { clearCache } = require('../../src/utils/analysisCache');

describe('POST /api/export for batch analysis', () => {
  let app;
  let server;
  let baseUrl;
  let tempDir;
  let fastLogPath;
  let slowLogPath;

  const fastLines = [
    '192.168.1.1 - - [24/May/2026:07:15:00 +0000] "GET /content/fast.html HTTP/1.1" 200 1234 "-" "curl/8.0" 50ms'
  ];
  const slowLines = [
    '192.168.1.2 - - [24/May/2026:07:16:00 +0000] "GET /content/slow.html HTTP/1.1" 200 2345 "-" "curl/8.0" 1500ms',
    '192.168.1.3 - - [24/May/2026:07:17:00 +0000] "GET /content/mid.html HTTP/1.1" 200 3456 "-" "curl/8.0" 300ms'
  ];

  beforeAll((done) => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-route-tests-'));
    fastLogPath = path.join(tempDir, 'access-fast.log');
    slowLogPath = path.join(tempDir, 'access-slow.log');
    fs.writeFileSync(fastLogPath, fastLines.join('\n'), 'utf8');
    fs.writeFileSync(slowLogPath, slowLines.join('\n'), 'utf8');

    app = express();
    app.use(express.json());
    app.use('/api', createExportRouter());

    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
      done();
    });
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
    return { status: response.status, text: await response.text() };
  }

  test('honours the request-log minTime/maxTime aliases when exporting a batch', async () => {
    const res = await post('/api/export/json', {
      mode: 'batch',
      input: [fastLogPath, slowLogPath],
      filters: { minTime: '1000' }
    });

    expect(res.status).toBe(200);
    const rows = JSON.parse(res.text);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.map((row) => row.url)).toEqual(['/content/slow.html']);
    expect(rows.every((row) => row.responseTime >= 1000)).toBe(true);
  });

  test('honours hourOfDay nested in filters, like the batch table and raw-events routes', async () => {
    /* Both access lines above fall in hour 07. A second hour in the same file
       makes the filter observable: reading body.hourOfDay only meant the export
       ignored the filters object the dashboard/table send and returned both
       hours while /api/raw-events/batch returned one. */
    const earlyPath = path.join(tempDir, 'access-early.log');
    fs.writeFileSync(earlyPath, [
      '192.168.1.9 - - [24/May/2026:02:05:00 +0000] "GET /content/early.html HTTP/1.1" 200 10 "-" "curl/8.0" 20ms'
    ].join('\n'), 'utf8');

    const nested = await post('/api/export/json', {
      mode: 'batch',
      input: [fastLogPath, earlyPath],
      filters: { hourOfDay: '07' }
    });
    const topLevel = await post('/api/export/json', {
      mode: 'batch',
      input: [fastLogPath, earlyPath],
      hourOfDay: '07'
    });

    expect(nested.status).toBe(200);
    const nestedRows = JSON.parse(nested.text);
    const topLevelRows = JSON.parse(topLevel.text);
    expect(nestedRows.map((row) => row.hour)).toEqual(['2026-05-24 07']);
    expect(nestedRows).toEqual(topLevelRows);
  });

  test('honours a clientIp filter nested in filters instead of exporting every client', async () => {
    /* The dashboard sends the access-log client filter as filters.clientIp;
       /api/raw-events/batch applies it, but the export whitelisted its own keys
       and dropped it — so the CSV contained rows from other clients. */
    const nested = await post('/api/export/json', {
      mode: 'batch',
      input: [fastLogPath, slowLogPath],
      filters: { clientIp: '192.168.1.2' }
    });

    expect(nested.status).toBe(200);
    const rows = JSON.parse(nested.text);
    expect(rows.map((row) => row.url)).toEqual(['/content/slow.html']);
    expect(rows.every((row) => row.clientIp === '192.168.1.2')).toBe(true);
  });

  test('honours the dispatcher filterAction nested in filters', async () => {
    const dispatcherOne = path.join(tempDir, 'dispatcher-one.log');
    const dispatcherTwo = path.join(tempDir, 'dispatcher-two.log');
    fs.writeFileSync(dispatcherOne, [
      '[Sun Mar 29 00:00:00 2026] [I] [pid 1 (tid 2)] Filter /content/site: ALLOW',
      '[Sun Mar 29 00:00:01 2026] [I] [pid 1 (tid 2)] Filter /content/private: BLOCK'
    ].join('\n'), 'utf8');
    fs.writeFileSync(dispatcherTwo, [
      '[Sun Mar 29 00:00:02 2026] [I] [pid 1 (tid 2)] "GET /content/site.html HTTP/1.1" HIT aem-publish 12ms [publishfarm/0]'
    ].join('\n'), 'utf8');

    const res = await post('/api/export/json', {
      mode: 'batch',
      input: [dispatcherOne, dispatcherTwo],
      filters: { filterAction: 'ALLOW' }
    });

    expect(res.status).toBe(200);
    const rows = JSON.parse(res.text);
    expect(rows.length).toBe(1);
    expect(rows[0].filterAction).toBe('ALLOW');
  });
});

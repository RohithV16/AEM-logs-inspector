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
});

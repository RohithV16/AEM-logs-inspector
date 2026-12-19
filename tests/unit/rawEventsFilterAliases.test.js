const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const createEventsRouter = require('../../src/routes/events');

/*
 * /api/raw-events and /api/raw-events/batch read the same filter vocabulary
 * (LOG-TYPES.md §6): `status`/`httpStatus`, `minTime`/`minResponseTime`,
 * `country`/`clientCountry` and `cache`/`cacheStatus` are aliases. Only the
 * batch endpoints honoured the first spelling of each pair; the single-file
 * route returned every row with success:true.
 */
describe('POST /api/raw-events filter aliases', () => {
  let app;
  let server;
  let baseUrl;
  let tempDir;
  let accessLogPath;
  let cdnLogPath;

  const accessLines = [
    '10.0.0.1 - - [29/Mar/2026:22:05:00 +0000] "GET /content/a.html HTTP/1.1" 200 900 "-" "curl/8.0" 40ms',
    '10.0.0.2 - - [29/Mar/2026:22:15:00 +0000] "POST /content/b.json HTTP/1.1" 500 120 "-" "curl/8.0" 1500ms',
    '10.0.0.3 - - [29/Mar/2026:22:25:00 +0000] "GET /content/c.html HTTP/1.1" 404 10 "-" "curl/8.0" 20ms'
  ];

  const cdnLines = [
    '{"timestamp":"2026-03-29T00:00:00+0000","status":200,"method":"GET","url":"/content/page.html","cache":"HIT","cli_country":"US","cli_ip":"10.1.1.1","pop":"IAD","res_ctype":"text/html"}',
    '{"timestamp":"2026-03-29T00:00:01+0000","status":404,"method":"GET","url":"/missing.html","cache":"MISS","cli_country":"GB","cli_ip":"10.1.1.2","pop":"LHR"}'
  ];

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-events-aliases-'));
    accessLogPath = path.join(tempDir, 'publish_aemaccess.log');
    cdnLogPath = path.join(tempDir, 'cdn_publish.log');
    fs.writeFileSync(accessLogPath, accessLines.join('\n') + '\n');
    fs.writeFileSync(cdnLogPath, cdnLines.join('\n') + '\n');

    app = express();
    app.use(express.json());
    app.use('/api', createEventsRouter());
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function rawEvents(body) {
    const response = await fetch(`${baseUrl}/api/raw-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return response.json();
  }

  test('access log honours the documented minTime/maxTime aliases', async () => {
    const baseline = await rawEvents({ filePath: accessLogPath, perPage: 100 });
    expect(baseline.success).toBe(true);
    expect(baseline.total).toBe(3);

    const viaMinTime = await rawEvents({ filePath: accessLogPath, perPage: 100, minTime: 999999 });
    expect(viaMinTime.success).toBe(true);
    expect(viaMinTime.total).toBe(0);
    expect(viaMinTime.events).toEqual([]);

    const viaMinResponseTime = await rawEvents({ filePath: accessLogPath, perPage: 100, minResponseTime: 999999 });
    expect(viaMinResponseTime.total).toBe(0);

    const viaMaxTime = await rawEvents({ filePath: accessLogPath, perPage: 100, maxTime: 100 });
    expect(viaMaxTime.total).toBe(2);
  });

  test('access log honours the documented status alias', async () => {
    const viaStatus = await rawEvents({ filePath: accessLogPath, perPage: 100, status: 500 });
    expect(viaStatus.success).toBe(true);
    expect(viaStatus.total).toBe(1);
    expect(viaStatus.events[0].status).toBe(500);

    const viaHttpStatus = await rawEvents({ filePath: accessLogPath, perPage: 100, httpStatus: 500 });
    expect(viaHttpStatus.total).toBe(1);
  });

  test('cdn log honours the documented country/cacheStatus aliases', async () => {
    const baseline = await rawEvents({ filePath: cdnLogPath, perPage: 100 });
    expect(baseline.success).toBe(true);
    expect(baseline.logType).toBe('cdn');
    expect(baseline.total).toBe(2);

    const viaCountry = await rawEvents({ filePath: cdnLogPath, perPage: 100, country: 'US' });
    expect(viaCountry.total).toBe(1);
    const viaClientCountry = await rawEvents({ filePath: cdnLogPath, perPage: 100, clientCountry: 'US' });
    expect(viaClientCountry.total).toBe(1);

    const viaCacheStatus = await rawEvents({ filePath: cdnLogPath, perPage: 100, cacheStatus: 'MISS' });
    expect(viaCacheStatus.total).toBe(1);
    const viaCache = await rawEvents({ filePath: cdnLogPath, perPage: 100, cache: 'MISS' });
    expect(viaCache.total).toBe(1);
  });
});

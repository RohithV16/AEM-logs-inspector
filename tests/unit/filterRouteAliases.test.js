const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const createFilterRouter = require('../../src/routes/filter');

/*
 * LOG-TYPES.md §6 publishes one filter vocabulary for the single-file and the
 * batch views: `status`/`httpStatus`, `minTime`/`minResponseTime`,
 * `maxTime`/`maxResponseTime`, `cache`/`cacheStatus` and `country`/
 * `clientCountry` are aliases. `/api/raw-events` and the batch endpoints honour
 * both spellings; `/api/filter` only read the canonical one, so
 * `minResponseTime=999999` or `clientCountry=GB` returned the whole file with
 * success:true (the aggregate contradicted the filter and the sibling endpoint).
 *
 * Each case asserts the alias response equals the canonical response, so a
 * future alias cannot drift from the name the services actually read.
 */
describe('POST /api/filter filter aliases', () => {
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
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'filter-aliases-'));
    accessLogPath = path.join(tempDir, 'publish_aemaccess.log');
    cdnLogPath = path.join(tempDir, 'cdn_publish.log');
    fs.writeFileSync(accessLogPath, accessLines.join('\n') + '\n');
    fs.writeFileSync(cdnLogPath, cdnLines.join('\n') + '\n');

    app = express();
    app.use(express.json());
    app.use('/api', createFilterRouter());
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function runFilter(filePath, filters) {
    const response = await fetch(`${baseUrl}/api/filter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath, filters })
    });
    return response.json();
  }

  test('access: httpStatus is the alias of status', async () => {
    const canonical = await runFilter(accessLogPath, { status: '500' });
    const alias = await runFilter(accessLogPath, { httpStatus: '500' });

    expect(canonical.success).toBe(true);
    expect(alias).toEqual(canonical);
    expect(alias.summary.totalRequests).toBe(1);
    expect(alias.statuses).toEqual({ 500: 1 });
  });

  test('access: minResponseTime/maxResponseTime are aliases of minTime/maxTime', async () => {
    const canonical = await runFilter(accessLogPath, { minTime: '1000' });
    const alias = await runFilter(accessLogPath, { minResponseTime: '1000' });

    expect(alias).toEqual(canonical);
    expect(alias.summary.totalRequests).toBe(1);

    const impossible = await runFilter(accessLogPath, { minResponseTime: '999999' });
    expect(impossible.success).toBe(true);
    expect(impossible.summary.totalRequests).toBe(0);

    const capped = await runFilter(accessLogPath, { maxResponseTime: '100' });
    const cappedCanonical = await runFilter(accessLogPath, { maxTime: '100' });
    expect(capped).toEqual(cappedCanonical);
    expect(capped.summary.totalRequests).toBe(2);
  });

  test('cdn: clientCountry is the alias of country', async () => {
    const canonical = await runFilter(cdnLogPath, { country: 'GB' });
    const alias = await runFilter(cdnLogPath, { clientCountry: 'GB' });

    expect(canonical.summary.totalRequests).toBe(1);
    expect(alias).toEqual(canonical);
  });

  test('cdn: cacheStatus is the alias of cache', async () => {
    const canonical = await runFilter(cdnLogPath, { cache: 'MISS' });
    const alias = await runFilter(cdnLogPath, { cacheStatus: 'MISS' });

    expect(canonical.summary.totalRequests).toBe(1);
    expect(alias).toEqual(canonical);
  });

  test('a blank alias does not override the canonical value', async () => {
    const result = await runFilter(accessLogPath, { status: '404', httpStatus: '' });
    expect(result.summary.totalRequests).toBe(1);
    expect(result.statuses).toEqual({ 404: 1 });
  });
});

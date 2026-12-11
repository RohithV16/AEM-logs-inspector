const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const createEventsRouter = require('../../src/routes/events');
const createFilterRouter = require('../../src/routes/filter');

/* buildCDNFilter reads `minTtfb`/`maxTtfb`/`minTtlb`/`maxTtlb`, and
   /api/filter hands it the whole filter object, but the /api/raw-events CDN
   branch copied only the two TTFB bounds. A TTLB bound therefore filtered the
   /api/filter summary and returned every row from the table with
   `success:true` — the same file answered with two different row sets. */
describe('CDN TTLB bounds on /api/raw-events', () => {
  let server;
  let baseUrl;
  let tempDir;
  let cdnLogPath;

  const cdnFixture = path.join(__dirname, '..', 'fixtures', 'cdn_ttlb_bounds.log');

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-events-ttlb-'));
    cdnLogPath = path.join(tempDir, 'cdn_publish.log');
    fs.copyFileSync(cdnFixture, cdnLogPath);

    const app = express();
    app.use(express.json());
    app.use('/api', createEventsRouter());
    app.use('/api', createFilterRouter());
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function post(route, body) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return response.json();
  }

  test('minTtlb and maxTtlb filter the table like they filter the summary', async () => {
    const baseline = await post('/api/raw-events', { filePath: cdnLogPath, perPage: 100 });
    expect(baseline.total).toBe(2);

    const slowOnly = await post('/api/raw-events', { filePath: cdnLogPath, perPage: 100, minTtlb: 1000 });
    expect(slowOnly.success).toBe(true);
    expect(slowOnly.total).toBe(1);
    expect(slowOnly.events[0].url).toBe('/slow.html');

    const fastOnly = await post('/api/raw-events', { filePath: cdnLogPath, perPage: 100, maxTtlb: 1000 });
    expect(fastOnly.total).toBe(1);
    expect(fastOnly.events[0].url).toBe('/fast.html');

    const summary = await post('/api/filter', {
      filePath: cdnLogPath,
      filters: { minTtlb: 1000 }
    });
    expect(summary.summary.totalRequests).toBe(slowOnly.total);
  });
});

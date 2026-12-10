const path = require('path');
const express = require('express');
const createEventsRouter = require('../../src/routes/events');
const { buildRequestFilter } = require('../../src/services/requestLogService');
const { clearCache } = require('../../src/utils/analysisCache');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
/* This access log carries one 2020 line and one 2026 line, so a date bound
   must drop exactly one of them. */
const ACCESS_LOG = path.join(FIXTURES, 'publish_httpdaccess.log');

describe('request/access date bounds', () => {
  test('buildRequestFilter compares the parser-normalised ISO timestamp', () => {
    /* The parser emits `timestamp` as ISO ("2020-07-17T09:14:41") and keeps the
       CLF text in `rawTimestamp`, so the bound has to read the ISO form. */
    const entry = { timestamp: '2020-07-17T09:14:41', status: 200, method: 'GET' };

    expect(buildRequestFilter({ from: '2026-01-01T00:00' })(entry)).toBe(false);
    expect(buildRequestFilter({ to: '2020-08-01T00:00' })(entry)).toBe(true);
    expect(buildRequestFilter({ from: '2020-01-01T00:00', to: '2020-12-31T23:59' })(entry)).toBe(true);
  });

  test('buildRequestFilter still understands the raw CLF timestamp', () => {
    const entry = { timestamp: '17/Jul/2020:09:14:41', status: 200, method: 'GET' };

    expect(buildRequestFilter({ from: '2026-01-01T00:00' })(entry)).toBe(false);
  });

  describe('POST /api/raw-events', () => {
    let app;
    let server;
    let baseUrl;

    beforeAll((done) => {
      app = express();
      app.use(express.json());
      app.use('/api', createEventsRouter());
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        done();
      });
    });

    afterAll((done) => {
      server.close(done);
    });

    beforeEach(() => {
      clearCache();
    });

    async function post(payload) {
      const response = await fetch(`${baseUrl}/api/raw-events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      return response.json();
    }

    test('applies from/to to access log events', async () => {
      const all = await post({ filePath: ACCESS_LOG });
      expect(all.success).toBe(true);
      expect(all.total).toBe(2);

      const bounded = await post({ filePath: ACCESS_LOG, from: '2026-01-01T00:00' });
      expect(bounded.success).toBe(true);
      expect(bounded.total).toBe(1);
      expect(bounded.events.map((event) => event.timestamp)).toEqual(['2026-03-29T00:00:01']);
    });
  });
});

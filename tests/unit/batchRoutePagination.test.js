const path = require('path');
const express = require('express');
const createMultiErrorRouter = require('../../src/routes/multiError');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const INPUT = [
  path.join(FIXTURES, 'author_aemerror.log'),
  path.join(FIXTURES, 'aemerror_iso_offset.log')
];

/* /api/raw-events clamps page/perPage before it reaches the extractor, but the
   two batch pages passed them through raw: page:-2 or perPage:"abc" produced
   Number -> NaN, the extractor skipped every row and the response reported
   success:true with perPage:null and totalPages:null (Math.ceil(total / NaN)),
   i.e. "no events" for a bundle that has them. Clamp in the same place for
   every paginated route so the response describes the page actually served. */
describe('batch paginated routes clamp page/perPage like /api/raw-events', () => {
  let server;
  let baseUrl;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api', createMultiErrorRouter());
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  async function post(route, body) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return response.json();
  }

  const routes = [
    ['/api/raw-events/batch', (extra) => ({ input: INPUT, ...extra })],
    ['/api/raw-events/multi-error', (extra) => ({ input: INPUT, ...extra })]
  ];

  test.each(routes)('%s rejects negative page and non-numeric perPage', async (route, buildBody) => {
    const data = await post(route, buildBody({ page: -2, perPage: 'abc' }));

    expect(data.success).toBe(true);
    expect(data.page).toBe(1);
    expect(data.perPage).toBe(50);
    expect(data.total).toBeGreaterThan(0);
    expect(data.events.length).toBeGreaterThan(0);
    expect(Number.isInteger(data.totalPages)).toBe(true);
    expect(data.totalPages).toBe(Math.ceil(data.total / 50));
  });

  test.each(routes)('%s treats perPage=0 as the default instead of dividing by zero', async (route, buildBody) => {
    const data = await post(route, buildBody({ perPage: 0 }));

    expect(data.success).toBe(true);
    expect(data.perPage).toBe(50);
    expect(data.totalPages).toBe(Math.ceil(data.total / 50));
    expect(data.events.length).toBeGreaterThan(0);
  });

  test.each(routes)('%s still honours a valid page/perPage pair', async (route, buildBody) => {
    const data = await post(route, buildBody({ page: 2, perPage: 2 }));

    expect(data.success).toBe(true);
    expect(data.page).toBe(2);
    expect(data.perPage).toBe(2);
    expect(data.events.length).toBeLessThanOrEqual(2);
    expect(data.totalPages).toBe(Math.ceil(data.total / 2));
  });
});

const path = require('path');
const express = require('express');
const createEventsRouter = require('../../src/routes/events');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ACCESS_LOG = path.join(FIXTURES, 'raw_events_bounds_aemaccess.log');

/*
 * LOG-TYPES.md §6: the single-file views share one date-bound vocabulary and
 * "a bound that cannot be parsed is reported, not silently ignored".
 * /api/filter, the batch pages and /api/raw-events/batch all read
 * startDate/endDate (the names the dashboard and README use) as well as
 * from/to. /api/raw-events read only from/to, so `startDate=2030-…` returned
 * every row with success:true and `startDate=garbage` was accepted silently —
 * the same filter the sibling endpoints rejected or applied.
 */
describe('POST /api/raw-events honours startDate/endDate like from/to', () => {
  let server;
  let baseUrl;

  beforeAll((done) => {
    const app = express();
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

  async function post(route, body) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return response.json();
  }

  const rawEvents = (extra) => post('/api/raw-events', { filePath: ACCESS_LOG, perPage: 100, ...extra });

  test('baseline reads every row of the fixture', async () => {
    const data = await rawEvents({});
    expect(data.success).toBe(true);
    expect(data.total).toBe(3);
  });

  test('startDate is the alias of from', async () => {
    const viaFrom = await rawEvents({ from: '2026-03-30T00:00:00' });
    const viaStartDate = await rawEvents({ startDate: '2026-03-30T00:00:00' });

    expect(viaFrom.total).toBe(1);
    expect(viaStartDate).toEqual(viaFrom);
  });

  test('endDate is the alias of to', async () => {
    const viaTo = await rawEvents({ to: '2026-03-29T23:59:59' });
    const viaEndDate = await rawEvents({ endDate: '2026-03-29T23:59:59' });

    expect(viaTo.total).toBe(2);
    expect(viaEndDate).toEqual(viaTo);
  });

  test('an unparseable startDate is reported, not ignored', async () => {
    const data = await rawEvents({ startDate: 'garbage' });

    expect(data.success).toBe(false);
    expect(data.error).toBe('Invalid start date');
  });

  test('an unparseable endDate is reported, not ignored', async () => {
    const data = await rawEvents({ endDate: 'garbage' });

    expect(data.success).toBe(false);
    expect(data.error).toBe('Invalid end date');
  });

  test('bounds are honoured for the other log types too', async () => {
    const dispatcher = path.join(FIXTURES, 'dispatcher_aemdispatcher.log');
    const data = await post('/api/raw-events', {
      filePath: dispatcher,
      perPage: 100,
      startDate: '2030-01-01T00:00:00'
    });

    expect(data.success).toBe(true);
    expect(data.total).toBe(0);
    expect(data.events).toEqual([]);
  });
});

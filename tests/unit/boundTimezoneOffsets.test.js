const { hasExplicitTimezone, parseTimestampAsUtc } = require('../../src/utils/dates');
const { buildRequestFilter } = require('../../src/services/requestLogService');
const { buildCDNFilter } = require('../../src/services/cdnLogService');
const { buildDispatcherFilter } = require('../../src/services/dispatcherLogService');
const { buildHttpdErrorFilter } = require('../../src/services/httpdErrorLogService');

/* Every filter path used to append 'Z' to any ISO bound that lacked a literal
   'Z' and a '+', so a bound written in a western offset
   (`2026-03-29T00:00:01-05:00` == 05:00:01Z) became Invalid Date, the bound was
   dropped and every row passed. */
describe('date bounds with an explicit negative offset', () => {
  const BEFORE_BOUND = '2026-03-29T04:00:00.000Z'; // earlier than 05:00:01Z
  const BOUND = '2026-03-29T00:00:01-05:00';       // == 05:00:01Z

  test('hasExplicitTimezone recognises both offset spellings and Z', () => {
    expect(hasExplicitTimezone('2026-03-29T00:00:01-05:00')).toBe(true);
    expect(hasExplicitTimezone('2026-03-29T00:00:01-0500')).toBe(true);
    expect(hasExplicitTimezone('2026-03-29T00:00:01+05:30')).toBe(true);
    expect(hasExplicitTimezone('2026-03-29T00:00:01.123Z')).toBe(true);
    expect(hasExplicitTimezone('2026-03-29T00:00:01.123z')).toBe(true);
    expect(hasExplicitTimezone('2026-03-29T00:00:01')).toBe(false);
    expect(hasExplicitTimezone('2026-03-29')).toBe(false);
    expect(hasExplicitTimezone('29.03.2026 00:00:01.123')).toBe(false);
  });

  test('a zone-less ISO value is read as UTC, an offset one is not shifted', () => {
    expect(parseTimestampAsUtc('2026-03-29T00:00:01').toISOString())
      .toBe('2026-03-29T00:00:01.000Z');
    expect(parseTimestampAsUtc(BOUND).toISOString()).toBe('2026-03-29T05:00:01.000Z');
  });

  test('a non-ISO stamp whose text contains a T is not forced to UTC', () => {
    // RFC-1123 ends in "GMT"; a bare 'T' check appended 'Z' and produced
    // Invalid Date, which callers read as "no bound" and let every row through.
    expect(parseTimestampAsUtc('Sun, 29 Mar 2026 14:30:15 GMT').toISOString())
      .toBe('2026-03-29T14:30:15.000Z');
  });

  test('request filter drops rows before a negative-offset from bound', () => {
    const entry = { timestamp: '29/Mar/2026:04:00:00 +0000', method: 'GET', status: 200 };
    expect(buildRequestFilter({ method: 'GET' })(entry)).toBe(true);
    expect(buildRequestFilter({ method: 'GET', from: BOUND })(entry)).toBe(false);
  });

  test('CDN filter drops rows before a negative-offset from bound', () => {
    const entry = { timestamp: BEFORE_BOUND, method: 'GET', status: 200 };
    expect(buildCDNFilter({ method: 'GET' })(entry)).toBe(true);
    expect(buildCDNFilter({ method: 'GET', from: BOUND })(entry)).toBe(false);
  });

  test('dispatcher filter drops rows before a negative-offset from bound', () => {
    const entry = { timestamp: BEFORE_BOUND, level: 'ERROR' };
    expect(buildDispatcherFilter({})(entry)).toBe(true);
    expect(buildDispatcherFilter({ from: BOUND })(entry)).toBe(false);
  });

  test('httpd error filter drops rows before a negative-offset from bound', () => {
    const entry = { timestamp: BEFORE_BOUND, level: 'error' };
    expect(buildHttpdErrorFilter({})(entry)).toBe(true);
    expect(buildHttpdErrorFilter({ from: BOUND })(entry)).toBe(false);
  });

  /* The YYYY-MM-DD matcher used to swallow the offset and read the wall clock
     as UTC, so a 05:00:01Z instant looked like 00:00:01Z. */
  test('a zoned entry timestamp is not truncated to its wall clock', () => {
    const entry = { timestamp: BOUND, level: 'ERROR' };
    const filter = buildDispatcherFilter({ to: '2026-03-29T04:59:59Z' });
    expect(filter(entry)).toBe(false);
  });
});

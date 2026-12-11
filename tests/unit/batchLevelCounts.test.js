const path = require('path');
const { getLogBatchPage } = require('../../src/services/multiErrorAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ERROR = path.join(FIXTURES, 'author_aemerror.log');
const ISO = path.join(FIXTURES, 'aemerror_iso_offset.log');

/* The level tabs are rendered from `levelCounts`. The single-file page and
   /api/raw-events/multi-error both publish the distribution for the
   level-agnostic filter set, but /api/raw-events/batch published the counts of
   the already-level-filtered rows: selecting WARN reported ERROR 0, so the tab
   that would have found the three error rows read (0) and a second click
   returned the whole corpus. */
describe('batch level counts cover every level, not just the selected one', () => {
  let unfiltered;
  let warnOnly;

  beforeAll(async () => {
    unfiltered = await getLogBatchPage([ERROR, ISO], {});
    warnOnly = await getLogBatchPage([ERROR, ISO], { level: 'WARN' });
  });

  test('selecting a level keeps the other tabs\' counts', () => {
    expect(warnOnly.levelCounts).toEqual(unfiltered.levelCounts);
    expect(warnOnly.levelCounts.ALL).toBe(unfiltered.total);
    expect(warnOnly.levelCounts.ERROR).toBeGreaterThan(0);
  });

  test('the filtered rows are still only the selected level', () => {
    expect(warnOnly.total).toBe(warnOnly.levelCounts.WARN);
    expect(warnOnly.total).toBeLessThan(unfiltered.total);
    warnOnly.events.forEach(event => expect(String(event.level).toUpperCase()).toBe('WARN'));
  });
});

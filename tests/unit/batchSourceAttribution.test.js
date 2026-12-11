const path = require('path');
const { analyzeBatch } = require('../../src/services/batchAnalysisService');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ERROR = path.join(FIXTURES, 'author_aemerror.log');
const REQUEST = path.join(FIXTURES, 'author_aemrequest.log');

/* Every batch event carries the file it was read from. The pipeline normalises
   entries with `{ filePath, logType }`, but the normaliser only looked at
   meta.sourceFile, so a merged batch reported totalSources 0, incidents with no
   sources, a blank Source File column, and a sourceFile filter that matched
   nothing. */
describe('batch events keep their source file', () => {
  let result;

  beforeAll(async () => {
    result = await analyzeBatch([ERROR, REQUEST]);
  });

  test('correlation summary counts the real sources, not zero', () => {
    expect(result.summary.totalEvents).toBeGreaterThan(0);
    expect(result.correlation.summary.totalSources).toBe(2);
  });

  test('every incident is attributed to a named source', () => {
    expect(result.correlation.incidents.length).toBeGreaterThan(0);
    result.correlation.incidents.forEach((incident) => {
      expect(incident.sources.length).toBeGreaterThan(0);
      incident.sources.forEach((source) => {
        expect(source.name).toBeTruthy();
      });
    });
  });

  test('merged events expose sourceFile/sourceName for the dashboard and export', async () => {
    const { collectBatchEvents } = require('../../src/services/batchAnalysisService');
    const events = await collectBatchEvents([ERROR, REQUEST]);
    expect(events.length).toBeGreaterThan(0);
    events.forEach((event) => {
      expect(event.sourceFile).toBeTruthy();
      expect(event.sourceName).toBe(path.basename(event.sourceFile));
    });
  });

  test('a sourceFile filter selects that file instead of dropping every row', async () => {
    const { analyzeMergedErrorFilters } = require('../../src/services/batchAnalysisService');
    const filtered = await analyzeMergedErrorFilters([ERROR, REQUEST], { sourceFile: 'author_aemrequest.log' });
    expect(filtered.summary.totalEvents).toBeGreaterThan(0);
    expect(filtered.levelCounts.ALL).toBe(filtered.summary.totalEvents);
  });
});

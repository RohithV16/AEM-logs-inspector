const path = require('path');
const { analyzeBatch, collectBatchEvents } = require('../../src/services/batchAnalysisService');
const {
  analyzeLogBatch,
  analyzeLogBatchFilters,
  getLogBatchPage
} = require('../../src/services/multiErrorAnalysisService');
const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');
const { detectLogSignature } = require('../../src/parser');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const ERROR_LOG = path.join(FIXTURES, 'author_aemerror.log');
/* One real error record among prose: 1 of 6 sampled lines match, the file name
   agrees with no parser, so LOG-TYPES.md §4/5 makes the file *unsupported*. */
const NOTES = path.join(FIXTURES, 'batch_unsupported_notes.log');

const sumByTypeFiles = (summary) =>
  Object.values(summary.byType).reduce((total, bucket) => total + bucket.files, 0);

describe('an unsupported batch member is refused, not half-parsed', () => {
  test('detection reports the file as unsupported for a real reason', async () => {
    const signature = await detectLogSignature(NOTES);
    expect(signature.supported).toBe(false);
    expect(signature.logType).toBe('unknown');
    expect(signature.unsupportedReason).toMatch(/only 1 of 6 sampled lines matched/i);
  });

  test('the single-file route refuses the same file', async () => {
    await expect(analyzeResolvedLogFile(NOTES)).rejects.toThrow(/Unknown log format/);
  });

  test('the batch drops the row the single-file route refuses to report', async () => {
    /* The AEM error stream is createEntryStream()'s fallback, so this file used
       to contribute one fabricated event: /api/analyze refused it while the
       batch counted it with success:true and no reason. */
    const result = await analyzeBatch([ERROR_LOG, NOTES]);
    const errorOnly = await analyzeBatch([ERROR_LOG, path.join(FIXTURES, 'author_aemrequest.log')]);

    expect(result.summary.totalEvents).toBe(2);
    expect(result.summary.byType.unknown.events).toBe(0);
    expect(result.summary.byType.unknown.files).toBe(1);
    expect(result.summary.failedFiles).toBe(1);
    expect(sumByTypeFiles(result.summary)).toBe(result.summary.totalFiles);
    expect(result.correlation.summary.totalEvents).toBe(2);
    // The fabricated 05.04.2026 ERROR must not reach the merged timeline.
    expect(result.correlation.incidents.flatMap(incident => incident.logTypes.map(type => type.name)))
      .not.toContain('unknown');
    expect(JSON.stringify(result.correlation)).not.toContain('failed to render');

    // Same rows the supported member contributes on its own.
    expect(errorOnly.summary.totalErrors).toBe(result.summary.totalErrors);
    expect(errorOnly.summary.uniqueErrors).toBe(result.summary.uniqueErrors);
  });

  test('every batch route reports the unsupported member and why', async () => {
    const expectedWarning = /batch_unsupported_notes\.log: Unknown log format: only 1 of 6/;

    const rows = await collectBatchEvents([ERROR_LOG, NOTES]);
    expect(rows).toHaveLength(2);

    const analysed = await analyzeLogBatch([ERROR_LOG, NOTES]);
    const filtered = await analyzeLogBatchFilters([ERROR_LOG, NOTES], {});
    const page = await getLogBatchPage([ERROR_LOG, NOTES], { perPage: 50 });

    for (const payload of [analysed, filtered, page]) {
      expect(payload.warnings).toHaveLength(1);
      expect(payload.warnings[0]).toMatch(expectedWarning);
      expect(payload.unsupportedSources).toHaveLength(1);
      expect(payload.unsupportedSources[0].fileName).toBe('batch_unsupported_notes.log');
      expect(payload.unsupportedSources[0].reason).toMatch(/only 1 of 6/);
    }

    expect(page.total).toBe(2);
    const source = analysed.sources.find(entry => entry.fileName === 'batch_unsupported_notes.log');
    expect(source.eventCount).toBe(0);
    expect(source.supported).toBe(false);
    expect(source.warning).toMatch(/only 1 of 6/);
  });

  test('the filtered and paged batch summaries count the same failed member', async () => {
    /* LOG-TYPES.md §6: on /api/analyze/batch, /api/filter/batch and
       /api/raw-events/batch the unsupported member is counted by
       `summary.failedFiles`. Only the analysis payload did: the two streaming
       routes reported `warnings`/`unsupportedSources` but left a summary whose
       totalFiles counted the file while nothing said how many were unreadable,
       so a client reading summary.failedFiles saw undefined on two of three
       routes for the same batch. */
    const input = [ERROR_LOG, NOTES];
    const analysed = await analyzeLogBatch(input);
    const filtered = await analyzeLogBatchFilters(input, {});
    const page = await getLogBatchPage(input, { perPage: 50 });

    expect(analysed.summary.failedFiles).toBe(1);
    for (const payload of [filtered, page]) {
      expect(payload.summary.totalFiles).toBe(2);
      expect(payload.summary.failedFiles).toBe(1);
    }

    // And a fully supported batch still says zero, not undefined.
    const clean = await analyzeLogBatchFilters([ERROR_LOG, path.join(FIXTURES, 'aemerror_iso_offset.log')], {});
    expect(clean.summary.failedFiles).toBe(0);
  });

  test('a batch of only unsupported files answers no rows and both reasons', async () => {
    const plain = path.join(FIXTURES, 'plain_text.log');
    const result = await analyzeLogBatch([NOTES, plain]);

    expect(result.summary.totalEvents).toBe(0);
    expect(result.summary.failedFiles).toBe(2);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.join(' ')).toMatch(/batch_unsupported_notes\.log/);
    expect(result.warnings.join(' ')).toMatch(/plain_text\.log/);
  });
});

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { analyzeResolvedLogFile } = require('../../src/services/logAnalysisService');
const { createLogStream } = require('../../src/parser');
const { resolveAnalysisTargets } = require('../../src/utils/files');

/*
 * Validation accepts compressed logs by extension, case-insensitively
 * (`utils/files.js` lowercases the extname). The streaming readers used to
 * compare `filePath.endsWith('.gz')`, so `AEM-ERROR.LOG.GZ` — accepted by
 * validation and detected by content — was piped through readline as raw
 * deflate bytes: zero entries, exit 0, a bundle that "analysed" nothing.
 */
describe('uppercase .GZ compressed logs', () => {
  const fixture = path.join(__dirname, '..', 'fixtures', 'author_aemerror.log');
  let workDir;

  beforeAll(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-gz-case-'));
  });

  afterAll(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function writeGz(name) {
    const target = path.join(workDir, name);
    fs.writeFileSync(target, zlib.gzipSync(fs.readFileSync(fixture)));
    return target;
  }

  test('streams entries from a .LOG.GZ file', async () => {
    const filePath = writeGz('UPPER.LOG.GZ');
    const entries = [];
    for await (const entry of createLogStream(filePath)) entries.push(entry);

    expect(entries.length).toBeGreaterThan(0);
    expect(entries.some(entry => entry.level === 'ERROR')).toBe(true);
  });

  test('the analysis returns the same rows for .GZ as for .gz', async () => {
    const lower = await analyzeResolvedLogFile(writeGz('lower.log.gz'));
    const upper = await analyzeResolvedLogFile(writeGz('UPPER.LOG.GZ'));

    expect(lower.payload.summary.totalLines).toBeGreaterThan(0);
    expect(upper.payload.summary.totalLines).toBe(lower.payload.summary.totalLines);
  });

  test('resolveAnalysisTargets keeps an uppercase archive-free .GZ target', () => {
    const filePath = writeGz('SITE.LOG.GZ');
    expect(resolveAnalysisTargets(filePath)).toEqual([filePath]);
  });
});

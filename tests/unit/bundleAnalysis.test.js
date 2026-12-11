const fs = require('fs');
const os = require('os');
const path = require('path');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const BUNDLE = path.join(FIXTURES, 'cloudmanager-bundle.zip');

let tempDir;
let analyzeResolvedLogFile;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-bundle-'));
  process.env.AEM_LOG_EXTRACT_DIR = tempDir;
  ({ analyzeResolvedLogFile } = require('../../src/services/logAnalysisService'));
});

afterAll(() => {
  delete process.env.AEM_LOG_EXTRACT_DIR;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Cloud Manager bundle analysis', () => {
  test('analyses every file in a zip and merges the result', async () => {
    const { logType, logFamily, payload } = await analyzeResolvedLogFile(BUNDLE);

    expect(logType).toBe('bundle');
    expect(logFamily).toBe('cloud-manager-bundle');
    expect(payload.success).toBe(true);
    expect(payload.archive).toBe('cloudmanager-bundle.zip');
    expect(payload.summary.totalFiles).toBe(6);
    expect(payload.summary.analyzedFiles).toBe(6);
    expect(payload.summary.failedFiles).toBe(0);

    const byType = payload.summary.byType;
    expect(byType.error.files).toBe(1);
    expect(byType.request.files).toBe(1);
    expect(byType.access.files).toBe(2);
    expect(byType.dispatcher.files).toBe(1);
    expect(byType.httpderror.files).toBe(1);

    const rowsByType = Object.fromEntries(
      Object.entries(byType).map(([type, bucket]) => [type, bucket.rows])
    );
    expect(rowsByType.error).toBeGreaterThan(0);
    expect(rowsByType.request).toBeGreaterThan(0);
    expect(rowsByType.access).toBeGreaterThan(0);
    expect(rowsByType.dispatcher).toBeGreaterThan(0);
    expect(rowsByType.httpderror).toBeGreaterThan(0);
  });

  test('reports per-file rows so a silent file is visible', async () => {
    const { payload } = await analyzeResolvedLogFile(BUNDLE);
    const files = payload.files.map(file => file.fileName);

    expect(files).toEqual(expect.arrayContaining([
      'author_aemerror.log',
      'dispatcher_aemdispatcher.log',
      'dispatcher_httpderror.log',
      'publish_httpdaccess.log'
    ]));

    payload.files.forEach(file => {
      expect(typeof file.rows).toBe('number');
      expect(file.supported).toBe(true);
    });
  });

  test('a mixed-format member counts its records instead of reporting zero rows', async () => {
    /* A member whose payload is the mixed shape has no `results` array and no
       single-type summary key, so countPayloadRows() fell through to `results`
       and returned 0. The bundle then said "detected, but no line produced an
       analysable row" while summary.totalEvents counted the file's six records. */
    const { execFileSync } = require('child_process');
    let hasZip = true;
    try {
      execFileSync('which', ['zip'], { stdio: 'ignore' });
    } catch (error) {
      hasZip = false;
    }
    if (!hasZip) return;

    const zipPath = path.join(tempDir, 'mixed.zip');
    const staging = path.join(tempDir, 'mixed-staging');
    fs.mkdirSync(staging, { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, 'mixed_formats.log'), path.join(staging, 'mixed_formats.log'));
    execFileSync('zip', ['-q', zipPath, 'mixed_formats.log'], { cwd: staging });

    const { payload } = await analyzeResolvedLogFile(zipPath);
    const member = payload.files[0];

    expect(member.logType).toBe('mixed');
    expect(member.summary.totalEvents).toBe(6);
    expect(member.rows).toBe(6);
    expect(payload.summary.byType.mixed.rows).toBe(6);
    expect(payload.emptyResult).toBe(false);
    expect(payload.warnings.join(' ')).not.toMatch(/no line produced an analysable row/i);
  });

  test('a bundle of unparsable logs says so instead of reporting success silently', async () => {
    const { execFileSync } = require('child_process');
    let hasZip = true;
    try {
      execFileSync('which', ['zip'], { stdio: 'ignore' });
    } catch (error) {
      hasZip = false;
    }
    if (!hasZip) {
      // Minimal runners may not ship the zip binary; the committed bundle already
      // covers extraction, so skip rather than fail the suite on tooling.
      return;
    }

    const zipPath = path.join(tempDir, 'bad.zip');
    const staging = path.join(tempDir, 'staging');
    fs.mkdirSync(staging, { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, 'plain_text.log'), path.join(staging, 'notes.log'));

    execFileSync('zip', ['-q', zipPath, 'notes.log'], { cwd: staging });

    const { payload } = await analyzeResolvedLogFile(zipPath);
    expect(payload.summary.totalFiles).toBe(1);
    expect(payload.summary.failedFiles).toBe(1);
    expect(payload.emptyResult).toBe(true);
    expect(payload.warnings.join(' ')).toMatch(/Unknown log format|no line produced an analysable row/i);
  });
});

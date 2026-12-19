const fs = require('fs');
const os = require('os');
const path = require('path');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const BUNDLE = path.join(FIXTURES, 'cloudmanager-bundle.zip');

let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-archive-'));
  process.env.AEM_LOG_EXTRACT_DIR = tempDir;
});

afterAll(() => {
  delete process.env.AEM_LOG_EXTRACT_DIR;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function freshRequire(modulePath) {
  jest.resetModules();
  return require(modulePath);
}

describe('archive support', () => {
  test('lists the entries of a Cloud Manager bundle', () => {
    const { listEntriesFromBuffer } = freshRequire('../../src/utils/archive');
    const entries = listEntriesFromBuffer(fs.readFileSync(BUNDLE));
    const names = entries.map(entry => entry.name).sort();

    expect(names).toEqual([
      'author_aemaccess.log',
      'author_aemerror.log',
      'author_aemrequest.log',
      'dispatcher_aemdispatcher.log',
      'dispatcher_httpderror.log',
      'publish_httpdaccess.log'
    ]);
  });

  test('extracts only log files and reuses the cached extraction', () => {
    const { extractArchive } = freshRequire('../../src/utils/archive');
    const first = extractArchive(BUNDLE);
    expect(first).toHaveLength(6);
    expect(first.every(file => fs.existsSync(file))).toBe(true);

    const second = extractArchive(BUNDLE);
    expect(second).toEqual(first);
  });

  test('resolveAnalysisTargets expands an archive into its members', () => {
    const { resolveAnalysisTargets } = freshRequire('../../src/utils/files');
    const targets = resolveAnalysisTargets(BUNDLE).map(file => path.basename(file));
    expect(targets).toContain('author_aemerror.log');
    expect(targets).toContain('dispatcher_httpderror.log');
    expect(targets).toHaveLength(6);
  });

  test('validateFilePath accepts .zip and still rejects other types', () => {
    const { validateFilePath } = freshRequire('../../src/utils/files');
    expect(validateFilePath(BUNDLE)).toBe(path.resolve(BUNDLE));
    expect(() => validateFilePath(path.join(FIXTURES, 'not-a-log.exe'))).toThrow(/Invalid file type/);
  });

  test('a zip that holds no logs is rejected with a clear message', () => {
    const { extractArchive } = freshRequire('../../src/utils/archive');
    const emptyZip = path.join(tempDir, 'empty.zip');
    // Minimal empty ZIP: end-of-central-directory record only.
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    fs.writeFileSync(emptyZip, eocd);

    expect(() => extractArchive(emptyZip)).toThrow(/no \.log, \.txt or \.gz files/i);
  });

  test('a zip that holds no logs keeps failing on later runs instead of a silent empty bundle', () => {
    const { extractArchive } = freshRequire('../../src/utils/archive');
    const emptyZip = path.join(tempDir, 'empty-twice.zip');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    fs.writeFileSync(emptyZip, eocd);

    expect(() => extractArchive(emptyZip)).toThrow(/no \.log, \.txt or \.gz files/i);
    // Before: the first run wrote a marker with an empty file list, so the
    // second run treated it as a cache hit and returned [] — the CLI then
    // printed an empty bundle and exited 0.
    expect(() => extractArchive(emptyZip)).toThrow(/no \.log, \.txt or \.gz files/i);
  });

  test('a non-zip file is rejected as corrupt, not misparsed', () => {
    const { extractArchive } = freshRequire('../../src/utils/archive');
    const bogus = path.join(tempDir, 'bogus.zip');
    fs.writeFileSync(bogus, 'definitely not a zip archive');
    expect(() => extractArchive(bogus)).toThrow(/end-of-central-directory/);
  });
});

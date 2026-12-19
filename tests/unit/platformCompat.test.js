const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseLogFile, parseAllLevels } = require('../../src/parser');
const { isExtractibleName } = require('../../src/utils/archive');
const { getCloudManagerCacheRootDisplay } = require('../../src/services/cloudManagerService');
const { getLogBatchPage } = require('../../src/services/multiErrorAnalysisService');

describe('cross-platform compatibility and PR follow-up fixes', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-platform-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('parseLogFile and parseAllLevels handle Windows CRLF line endings', () => {
    const filePath = path.join(tempDir, 'crlf.log');
    const lines = [
      '29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Logger] First error',
      'java.lang.IllegalStateException: boom',
      '29.03.2026 14:30:16.123 [qtp-2] *WARN* [com.example.Logger] Second warning'
    ];
    fs.writeFileSync(filePath, lines.join('\r\n'), 'utf8');

    const errors = parseLogFile(filePath);
    expect(errors).toHaveLength(2);
    expect(errors[0].message).toBe('First error');
    expect(errors[0].stackTrace).not.toContain('\r');

    const all = parseAllLevels(filePath);
    expect(all).toHaveLength(2);
    expect(all[1].message).toBe('Second warning');
  });

  test('archive member checks handle Windows-style backslash separators', () => {
    expect(isExtractibleName('nested\\logs\\error.log')).toBe(true);
    expect(isExtractibleName('nested\\logs\\error.GZ')).toBe(true);
    expect(isExtractibleName('nested\\logs\\payload.exe')).toBe(false);
    expect(isExtractibleName('nested\\logs\\noextension')).toBe(false);
  });

  test('Cloud Manager cache path is displayed relative to the home directory', () => {
    expect(getCloudManagerCacheRootDisplay()).toBe(`~${path.sep}.aem-logs`);
  });

  test('a single mixed-format file can use the batch raw-events page', async () => {
    const mixedFile = path.join(__dirname, '..', 'fixtures', 'mixed_formats.log');
    const page = await getLogBatchPage([mixedFile], { page: 1, perPage: 50 });

    expect(page.success).toBe(true);
    expect(page.batchLogType).toBe('mixed');
    expect(page.total).toBe(6);
    expect(page.events).toHaveLength(6);
    expect(new Set(page.events.map(event => event.logType))).toEqual(new Set([
      'request', 'access', 'cdn', 'dispatcher', 'error', 'httpderror'
    ]));
  });
});

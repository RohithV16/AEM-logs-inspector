const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { detectLogSignature, scoreLogFamilies } = require('../../src/parser');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const fixture = name => path.join(FIXTURES, name);

describe('content-scored detection', () => {
  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-detection-'));
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('content wins over a misleading file name (Apache error.log)', async () => {
    const signature = await detectLogSignature(fixture('apache_error.log'));
    expect(signature.logType).toBe('httpderror');
    expect(signature.supported).toBe(true);
    expect(signature.matchRatio).toBeGreaterThan(0.9);
    expect(signature.warning).toBe('');
  });

  test('httperror alias is a real log name, not a dispatcher log', async () => {
    const signature = await detectLogSignature(fixture('dispatcher_httperror_2026-03-29.log'));
    expect(signature.logType).toBe('httpderror');
    expect(signature.logFamily).toBe('httpd-error');
  });

  test('a .gz file is sniffed through gzip instead of as binary', async () => {
    const gzPath = path.join(tempDir, 'author_aemerror_unknown.log.gz');
    const content = fs.readFileSync(fixture('author_aemerror.log'), 'utf-8');
    fs.writeFileSync(gzPath, zlib.gzipSync(content));

    const signature = await detectLogSignature(gzPath);
    expect(signature.logType).toBe('error');
    expect(signature.supported).toBe(true);
    expect(signature.matchedLines).toBeGreaterThan(0);
  });

  test('a file whose lines match no parser is reported unsupported with a reason', async () => {
    const signature = await detectLogSignature(fixture('cdn_tsv.log'));
    expect(signature.supported).toBe(false);
    expect(signature.logType).toBe('unknown');
    expect(signature.unsupportedReason).toMatch(/Unknown log format/);
    expect(signature.unsupportedReason).toMatch(/cdn/);
    expect(signature.sampleLines.length).toBeGreaterThan(0);
  });

  test('an unindented exception line after a record does not lower the score', async () => {
    const file = path.join(tempDir, 'exception-after-record.log');
    fs.writeFileSync(file, [
      '16.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.A] Failed request',
      'java.io.IOException: disk not ready'
    ].join('\n'));

    const signature = await detectLogSignature(file);
    expect(signature.logType).toBe('error');
    expect(signature.supported).toBe(true);
    expect(signature.matchRatio).toBe(1);
  });

  test('a file that only accidentally looks like a log stays unsupported', async () => {
    const weak = path.join(tempDir, 'malformed-notes.log');
    fs.writeFileSync(weak, [
      'some text',
      '29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Logger] only one real line',
      'and some more text'
    ].join('\n'));

    const signature = await detectLogSignature(weak);
    expect(signature.supported).toBe(false);
    expect(signature.unsupportedReason).toMatch(/Unknown log format/);
  });

  test('plain prose is unsupported rather than silently parsed as errors', async () => {
    const signature = await detectLogSignature(fixture('plain_text.log'));
    expect(signature.supported).toBe(false);
  });

  test('stack traces do not count against the error parser', () => {
    const lines = fs.readFileSync(fixture('author_aemerror.log'), 'utf-8').trim().split('\n');
    const scores = scoreLogFamilies(lines);
    expect(scores.counts.error).toBe(2);
    expect(scores.considered).toBe(2);
  });

  test('every supported fixture is detected as its own type', async () => {
    const expectations = {
      'author_aemerror.log': 'error',
      'author_aemrequest.log': 'request',
      'author_aemaccess.log': 'access',
      'publish_httpdaccess.log': 'access',
      'dispatcher_aemdispatcher.log': 'dispatcher',
      'dispatcher_httpderror.log': 'httpderror',
      'cdn_2026-03-29.log': 'cdn'
    };

    for (const [name, expected] of Object.entries(expectations)) {
      const signature = await detectLogSignature(fixture(name));
      expect({ name, logType: signature.logType }).toEqual({ name, logType: expected });
      expect(signature.supported).toBe(true);
    }
  });
});

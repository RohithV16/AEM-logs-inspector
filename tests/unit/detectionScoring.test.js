const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { detectLogSignature, scoreLogFamilies, parseLine } = require('../../src/parser');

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

  test('ISO error lines with an offset or no fraction are parsed, not just detected', async () => {
    // Regression: detection counted any `YYYY-MM-DDTHH:MM:SS…` prefix as error, but
    // LOG_PATTERN_ISO only accepted `.123Z`, so an ISO log with a `+05:30` offset (or
    // no fraction) was "supported" with 0 rows and exit 0.
    const signature = await detectLogSignature(fixture('aemerror_iso_offset.log'));
    expect(signature.logType).toBe('error');
    expect(signature.supported).toBe(true);
    expect(signature.matchedLines).toBe(3);

    const lines = fs.readFileSync(fixture('aemerror_iso_offset.log'), 'utf-8').trim().split('\n');
    const parsed = lines.map(line => parseLine(line));
    expect(parsed.every(Boolean)).toBe(true);
    expect(parsed.map(entry => entry.level)).toEqual(['ERROR', 'WARN', 'ERROR']);
    expect(parsed[0].timestamp).toBe('2026-03-29T00:00:01.123+05:30');
    expect(parsed[2].timestamp).toBe('2026-03-29T00:00:03Z');
  });

  test('an ISO-looking line the error parser cannot read does not score as error', () => {
    // A bare ISO prefix with no `*LEVEL*` marker is not an AEM error record; it used
    // to inflate matchedLines and turn an unknown file into an empty error report.
    const scores = scoreLogFamilies(['2026-03-29T00:00:01.123+05:30 just some text']);
    expect(scores.counts.error).toBe(0);
  });

  test('every supported fixture is detected as its own type', async () => {
    const expectations = {
      'author_aemerror.log': 'error',
      'aemerror_iso_offset.log': 'error',
      'author_aemrequest.log': 'request',
      'author_aemaccess.log': 'access',
      'publish_httpdaccess.log': 'access',
      'dispatcher_aemdispatcher.log': 'dispatcher',
      'dispatcher_httpderror.log': 'httpderror',
      'apache_error_legacy_2_2.log': 'httpderror',
      'cdn_2026-03-29.log': 'cdn'
    };

    for (const [name, expected] of Object.entries(expectations)) {
      const signature = await detectLogSignature(fixture(name));
      expect({ name, logType: signature.logType }).toEqual({ name, logType: expected });
      expect(signature.supported).toBe(true);
    }
  });
});

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLI = path.join(__dirname, '..', '..', 'src', 'index.js');

/* Minimal stored-method ZIP writer so the fixture is built from readable text
   instead of an opaque committed binary. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index++) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, text] of Object.entries(files)) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const data = Buffer.from(text, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    locals.push(local, nameBuffer, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10); // stored
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);

    offset += local.length + nameBuffer.length + data.length;
  }

  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuffer, eocd]);
}

describe('CLI exit status for unanalysable archives', () => {
  let tempDir;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aem-cli-exit-'));
  });

  afterEach(() => {
    delete process.env.AEM_LOG_EXTRACT_DIR;
  });

  afterAll(() => {
    delete process.env.AEM_LOG_EXTRACT_DIR;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function runCli(target) {
    return spawnSync(process.execPath, [CLI, 'analyze', target], {
      encoding: 'utf8',
      env: { ...process.env, AEM_LOG_EXTRACT_DIR: tempDir }
    });
  }

  test('an archive whose members all fail exits non-zero, like a bare unsupported file', () => {
    const prose = 'plain prose, no timestamp at all\nsecond line of prose\n';

    const bare = path.join(tempDir, 'notes.log');
    fs.writeFileSync(bare, prose);
    expect(runCli(bare).status).toBe(1);

    const zipped = path.join(tempDir, 'prose.zip');
    fs.writeFileSync(zipped, buildZip({ 'notes.log': prose }));

    const result = runCli(zipped);
    // Before: 0 analysed, 1 failed printed, exit 0 — indistinguishable from a
    // good run for a script. The payload already carried success: false.
    expect(result.stdout).toContain('0 analysed, 1 failed');
    expect(result.status).toBe(1);
  });

  test('an archive that does analyse files still exits 0', () => {
    const lines = [
      '29/Mar/2026:00:00:00 +0000 [1] -> GET /content/site.html HTTP/1.1 [cm-p167805-e1796674-aem-author-5795b955bb-6slp7]',
      '29/Mar/2026:00:00:01 +0000 [1] <- 200 text/html 42ms [cm-p167805-e1796674-aem-author-5795b955bb-6slp7]'
    ].join('\n');
    const zipped = path.join(tempDir, 'good.zip');
    fs.writeFileSync(zipped, buildZip({ 'author_aemrequest.log': lines }));

    expect(runCli(zipped).status).toBe(0);
  });
});

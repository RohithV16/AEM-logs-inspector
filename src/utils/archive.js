/* === ZIP archive support ===
 *
 * Cloud Manager's "Download Logs" action (and `aio cloudmanager:download-logs`
 * with more than one day) hands back a ZIP of per-day log files. The tool used
 * to reject those outright ("Invalid file type"), which meant the single most
 * common way of getting production logs could not be analysed at all.
 *
 * Implemented with Node's own zlib so it works on any machine without `unzip`:
 * read the central directory, inflate each entry, write it to a cache directory
 * keyed by the archive's identity (path + size + mtime), and hand back the log
 * files inside it. Extraction is bounded (entry count, per-file and total
 * uncompressed size) and zip-slip safe (every entry is reduced to a basename).
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ARCHIVE_EXTENSIONS = ['.zip'];
const EXTRACTIBLE_EXTENSIONS = ['.log', '.txt', '.gz'];
const MAX_ARCHIVE_ENTRIES = 500;
const MAX_ENTRY_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;
const MARKER_FILE = '.extracted.json';

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function getExtractRoot() {
  return process.env.AEM_LOG_EXTRACT_DIR
    || path.join(os.homedir(), '.aem-logs', 'extracted');
}

function isArchivePath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return ARCHIVE_EXTENSIONS.includes(ext);
}

function isExtractibleName(name) {
  const normalized = String(name || '').replace(/\\/g, '/').toLowerCase();
  return EXTRACTIBLE_EXTENSIONS.includes(path.posix.extname(normalized));
}

/** Reads a uint64 that may not need the full range; falls back to Number. */
function readUInt64(buffer, offset) {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('ZIP entry is too large to handle safely.');
  }
  return Number(value);
}

function findEndOfCentralDirectory(buffer) {
  const minOffset = Math.max(0, buffer.length - 0xffff - 22);
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  return -1;
}

function readZip64EndOfCentralDirectory(buffer, eocdOffset) {
  if (eocdOffset < 20) return null;
  const locatorOffset = eocdOffset - 20;
  if (buffer.readUInt32LE(locatorOffset) !== ZIP64_LOCATOR_SIGNATURE) return null;
  const zip64Offset = readUInt64(buffer, locatorOffset + 8);
  if (zip64Offset < 0 || zip64Offset + 56 > buffer.length) return null;
  if (buffer.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIGNATURE) return null;
  return {
    totalEntries: readUInt64(buffer, zip64Offset + 32),
    centralDirectoryOffset: readUInt64(buffer, zip64Offset + 48)
  };
}

function parseZip64Extra(extra, entry) {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(offset);
    const size = extra.readUInt16LE(offset + 2);
    const bodyStart = offset + 4;
    if (bodyStart + size > extra.length) break;
    if (headerId === 0x0001) {
      let cursor = bodyStart;
      if (entry.uncompressedSize === 0xffffffff && cursor + 8 <= bodyStart + size) {
        entry.uncompressedSize = readUInt64(extra, cursor);
        cursor += 8;
      }
      if (entry.compressedSize === 0xffffffff && cursor + 8 <= bodyStart + size) {
        entry.compressedSize = readUInt64(extra, cursor);
        cursor += 8;
      }
      if (entry.localHeaderOffset === 0xffffffff && cursor + 8 <= bodyStart + size) {
        entry.localHeaderOffset = readUInt64(extra, cursor);
      }
      break;
    }
    offset = bodyStart + size;
  }
  return entry;
}

/**
 * Lists the entries of a ZIP archive held in memory.
 * @param {Buffer} buffer
 * @returns {Array<{name: string, method: number, compressedSize: number, uncompressedSize: number, localHeaderOffset: number}>}
 */
function listEntriesFromBuffer(buffer) {
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) {
    throw new Error('Not a ZIP archive: end-of-central-directory record not found.');
  }

  let totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || centralOffset === 0xffffffff) {
    const zip64 = readZip64EndOfCentralDirectory(buffer, eocdOffset);
    if (zip64) {
      totalEntries = zip64.totalEntries;
      centralOffset = zip64.centralDirectoryOffset;
    }
  }

  if (totalEntries > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`Archive has ${totalEntries} entries; refusing to extract more than ${MAX_ARCHIVE_ENTRIES}.`);
  }

  const entries = [];
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) break;

    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const extra = buffer.slice(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);

    const entry = parseZip64Extra(extra, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    });

    entries.push(entry);
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

/** Reduces an archive entry name to a safe basename (zip-slip guard). */
function safeEntryName(rawName) {
  const base = path.basename(String(rawName || '').replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..' || base.includes('\0')) return '';
  return base;
}

function readEntryData(buffer, entry) {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL_SIGNATURE) {
    throw new Error(`Corrupt ZIP entry: ${entry.name}`);
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new Error(`Corrupt ZIP entry: ${entry.name}`);
  }
  const raw = buffer.subarray(dataStart, dataEnd);

  if (entry.method === 0) return raw;
  if (entry.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: Math.max(entry.uncompressedSize, 1) * 2 + 1024 });
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

function archiveCacheKey(archivePath) {
  // NOSONAR -- archivePath is a validated .zip target from the local CLI or the API boundary.
  const stats = fs.statSync(archivePath);
  return crypto
    .createHash('sha1')
    .update(`${path.resolve(archivePath)}|${stats.size}|${Math.round(stats.mtimeMs)}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Extracts the log files of a ZIP archive into the extraction cache.
 * Reuses a previous extraction for the same archive identity.
 * @param {string} archivePath
 * @returns {string[]} absolute paths of extracted log files
 */
function extractArchive(archivePath) {
  const resolved = path.resolve(archivePath);
  const targetDir = path.join(getExtractRoot(), archiveCacheKey(resolved));
  const markerPath = path.join(targetDir, MARKER_FILE);

  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    // An empty list is the marker of a failed extraction (an archive with no
    // logs), not a usable cache entry: treating it as a hit turned the second
    // run of the same archive into a silent empty bundle instead of the error.
    if (Array.isArray(marker.files) && marker.files.length > 0) {
      const existing = marker.files.filter(file => fs.existsSync(file));
      if (existing.length === marker.files.length) {
        // Replay the members that failed to decompress, so a cached run reports
        // the same "N analysed, M failed" as the first run.
        Object.defineProperty(existing, 'failures', {
          value: Array.isArray(marker.failures) ? marker.failures : [],
          enumerable: false
        });
        return existing;
      }
    }
  } catch (error) {
    // No usable marker: extract again.
  }

  // NOSONAR -- resolved is the validated .zip archive path; extracting its log members is the tool's purpose.
  const buffer = fs.readFileSync(resolved);
  const entries = listEntriesFromBuffer(buffer);
  fs.mkdirSync(targetDir, { recursive: true });

  const extracted = [];
  const failures = [];
  let totalBytes = 0;

  for (const entry of entries) {
    if (!isExtractibleName(entry.name)) continue;
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) continue;

    totalBytes += entry.uncompressedSize;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error('Archive expands to more than 8GB; refusing to extract it.');
    }

    const fileName = safeEntryName(entry.name);
    if (!fileName) continue;

    const target = path.join(targetDir, fileName);
    // Two entries can share a basename once directories are stripped.
    const uniqueTarget = fs.existsSync(target)
      ? path.join(targetDir, `${path.basename(fileName, path.extname(fileName))}-${extracted.length}${path.extname(fileName)}`)
      : target;

    /* One unreadable member must not abort the bundle. An unsupported
       compression method or corrupt deflate used to throw out of the whole
       archive: the other members were never analysed, the caller saw a raw zlib
       message instead of "N analysed, M failed", and the partial cache left
       behind (no marker) made the next run extract those members again as
       "name-0.log". */
    let data;
    try {
      data = readEntryData(buffer, entry);
    } catch (error) {
      failures.push({ name: fileName, reason: error.message });
      continue;
    }

    fs.writeFileSync(uniqueTarget, data);
    extracted.push(uniqueTarget);
  }

  if (!extracted.length) {
    // Keep the plain message when nothing matched the archive filters; mention
    // the cause when members existed but none could be decompressed.
    if (failures.length) {
      throw new Error(`The archive contains no readable .log, .txt or .gz files. First failure: ${failures[0].reason}`);
    }
    throw new Error('The archive contains no .log, .txt or .gz files.');
  }

  fs.writeFileSync(markerPath, JSON.stringify({ archive: resolved, files: extracted, failures }, null, 2));

  /* Carry the per-member failures so the bundle report can list them. Kept
     non-enumerable: the array is still the plain list of paths callers expect. */
  Object.defineProperty(extracted, 'failures', { value: failures, enumerable: false });
  return extracted;
}

/**
 * Resolves a path that may be a ZIP archive into the log files it contains.
 * @param {string} archivePath
 * @returns {string[]}
 */
function resolveArchiveTargets(archivePath) {
  return extractArchive(archivePath);
}

module.exports = {
  ARCHIVE_EXTENSIONS,
  MAX_ARCHIVE_ENTRIES,
  isArchivePath,
  isExtractibleName,
  listEntriesFromBuffer,
  extractArchive,
  resolveArchiveTargets,
  getExtractRoot
};

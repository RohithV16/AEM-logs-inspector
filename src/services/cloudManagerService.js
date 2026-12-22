const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const crossSpawn = require('cross-spawn');
const {
  detectLogSignature,
  detectLogTypeFromLine,
  parseLine,
  parseRequestLine,
  parseCDNLine,
  parseDispatcherLine,
  parseHttpdErrorLine,
  parseAccessLine
} = require('../parser');
const { CLOUD_MANAGER_LOG_OPTIONS, resolveLogTypeFromFileName } = require('../logTypes');
const { isAllowedLogFile } = require('../utils/files');

const AIO_BINARY = 'aio';
const DATE_TOKEN_PATTERN = /(\d{4}[-_]\d{2}[-_]\d{2}|\d{2}[-_]\d{2}[-_]\d{4})/;
const CLOUD_MANAGER_CACHE_ROOT = path.join(os.homedir(), '.aem-logs');
const CLOUD_MANAGER_CACHE_INDEX = 'index.json';

/* Everything that reaches `aio` argv or a cache directory path is validated
   against a strict allowlist. The values are Cloud Manager IDs, service/log
   names and the IMS context name; none of them can legitimately contain
   whitespace (except the display context name), path separators, shell
   metacharacters or a leading dash that the CLI could interpret as an option.
   `cross-spawn` already avoids a shell, so this is defence in depth against
   argument injection (Sonar S6350). */
const CLOUD_MANAGER_ARGUMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CLOUD_MANAGER_CONTEXT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/;

function assertSafeCloudManagerArgument(value, label) {
  const text = String(value ?? '');
  if (!CLOUD_MANAGER_ARGUMENT_PATTERN.test(text) || text.includes('..')) {
    throw new Error(`Invalid Cloud Manager ${label}.`);
  }
  return text;
}

function assertSafeCloudManagerContextName(value) {
  const text = String(value ?? '');
  if (!CLOUD_MANAGER_CONTEXT_PATTERN.test(text) || text.includes('..')) {
    throw new Error('Invalid Cloud Manager IMS context name.');
  }
  return text;
}

/* Rejections carry the CLI's own stdout/stderr, but a plain object is not an
   Error: `catch (e) { e.message }` lost the text and stack analysis (Sonar
   S6671). Wrap the same fields in an Error so both shapes keep working. */
function createAioFailure(fields = {}) {
  const detail = fields.stderr || fields.stdout || (fields.error && fields.error.message) || 'aio command failed';
  const failure = new Error(String(detail));
  failure.error = fields.error;
  failure.stdout = fields.stdout || '';
  failure.stderr = fields.stderr || '';
  return failure;
}

const AIO_OUTPUT_LIMIT = 20 * 1024 * 1024;

/* cross-spawn resolves npm-installed .cmd shims on Windows and shebang
   executables on POSIX, without going through a shell (so arguments such as
   user-supplied ids and paths cannot be interpreted as shell syntax). */
function execAioRawCommand(args) {
  if (process.env.MOCK_AIO === 'true' && !process.env.JEST_WORKER_ID) {
    return mockAioExecution(args);
  }

  return new Promise((resolve, reject) => {
    const child = crossSpawn(AIO_BINARY, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let overflowed = false;

    const finish = (failure, result) => {
      if (settled) return;
      settled = true;
      if (failure) reject(failure);
      else resolve(result);
    };

    const fail = (error) => {
      finish(createAioFailure({
        error,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim()
      }));
    };

    child.stdout.on('data', (chunk) => {
      if (overflowed) return;
      stdout += chunk;
      if (stdout.length > AIO_OUTPUT_LIMIT) {
        overflowed = true;
        child.kill();
        fail(new Error('Cloud Manager command output exceeded 20MB.'));
      }
    });
    child.stderr.on('data', (chunk) => {
      if (overflowed) return;
      stderr += chunk;
      if (stderr.length > AIO_OUTPUT_LIMIT) {
        overflowed = true;
        child.kill();
        fail(new Error('Cloud Manager command output exceeded 20MB.'));
      }
    });
    child.once('error', fail);
    child.once('close', (code, signal) => {
      if (overflowed) return;
      if (code !== 0) {
        fail(new Error(`aio exited with ${code !== null ? `code ${code}` : `signal ${signal || 'unknown'}`}`));
        return;
      }
      finish(null, {
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim()
      });
    });
  });
}

function mockAioExecution(args) {
  const command = args.join(' ');
  console.log(`[MOCK_AIO] Executing: aio ${command}`);

  if (command.includes('cloudmanager:list-programs')) {
    return Promise.resolve({
      stdout: JSON.stringify([
        { id: '12345', name: 'Mock Program A', enabled: true },
        { id: '67890', name: 'Mock Program B', enabled: true }
      ]),
      stderr: ''
    });
  }

  if (command.includes('cloudmanager:program:list-environments')) {
    return Promise.resolve({
      stdout: JSON.stringify([
        { id: '456', name: 'author', type: 'author', status: 'ready' },
        { id: '789', name: 'publish', type: 'publish', status: 'ready' }
      ]),
      stderr: ''
    });
  }

  if (command.includes('cloudmanager:environment:list-available-log-options')) {
    // Mirrors the options Adobe's `aio cloudmanager:list-available-log-options`
    // returns for a current environment: author/publish/preview_publish expose
    // aemerror, aemrequest, aemaccess and cdn; the dispatcher tiers expose
    // aemdispatcher, httpderror and httpdaccess.
    return Promise.resolve({
      stdout: JSON.stringify(CLOUD_MANAGER_LOG_OPTIONS),
      stderr: ''
    });
  }

  if (command.includes('download-logs')) {
    // Extract output directory
    let outputDir = '.';
    const dirIndex = args.indexOf('--outputDirectory');
    if (dirIndex >= 0 && args[dirIndex + 1]) {
      outputDir = args[dirIndex + 1];
    }

    // Create a dummy log file to satisfy the analyzer
    const fs = require('fs');
    const path = require('path');
    const dummyLogPath = path.join(outputDir, 'author_aemerror_mock.log');
    
    try {
      if (!fs.existsSync(outputDir)) {
        fs.mkdirSync(outputDir, { recursive: true });
      }
      fs.writeFileSync(dummyLogPath, [
        '16.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Mock] Mock error message for CI',
        'java.lang.RuntimeException: Mock stack trace line 1',
        '\tat com.example.Mock.doSomething(Mock.java:10)'
      ].join('\n'), 'utf8');
      
      return Promise.resolve({
        stdout: `Downloaded 1 file to ${outputDir}`,
        stderr: ''
      });
    } catch (err) {
      return Promise.reject(createAioFailure({
        error: err,
        stdout: '',
        stderr: `Failed to create mock log file: ${err.message}`
      }));
    }
  }

  return Promise.reject(createAioFailure({
    error: { code: 'MOCK_UNSUPPORTED' },
    stdout: '',
    stderr: `Mocking for command "aio ${command}" is not implemented.`
  }));
}


async function execAioCommand(args) {
  try {
    return await execAioRawCommand(args);
  } catch (result) {
    throw createCloudManagerError(result.error, result.stderr || result.stdout);
  }
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

function normalizeCloudManagerErrorText(error, output = '') {
  return stripAnsi(`${error && error.message ? error.message : ''}\n${output}`).trim();
}

function isNetworkCloudManagerFailure(text = '') {
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|getaddrinfo|unable to resolve|network|certificate|TLS|SSL|socket hang up/i.test(text);
}

function isAuthCloudManagerFailure(text = '') {
  return /auth:login|not logged in|login required|expired token|invalid token|access token|unauthorized|401|ims/i.test(text);
}

function isConfigCloudManagerFailure(text = '') {
  return /cloudmanager_orgid|cloudmanager_programid|no org selected|organization context|program context|missing org|missing program|org:select/i.test(text);
}

function isPermissionCloudManagerFailure(text = '') {
  return /permission denied|insufficient privileges|not authorized|access denied|forbidden|403/i.test(text);
}

function createCloudManagerError(error, output = '') {
  const text = normalizeCloudManagerErrorText(error, output);

  if (error && error.code === 'ENOENT') {
    return new Error('Adobe aio CLI was not found. Install it first and make sure `aio` is available in PATH.');
  }
  if (/plugins:install|aio-cli-plugin-cloudmanager|command not found/i.test(text)) {
    return new Error('Adobe Cloud Manager plugin is missing. Run `aio plugins:install @adobe/aio-cli-plugin-cloudmanager` and try again.');
  }
  if (isNetworkCloudManagerFailure(text)) {
    return new Error('Unable to reach Adobe Cloud Manager. Check internet/VPN/proxy/DNS access to `cloudmanager.adobe.io` and try again.');
  }
  if (isAuthCloudManagerFailure(text)) {
    return new Error('Adobe aio CLI authentication for Cloud Manager is incomplete or expired. Run `aio auth:login` and try again.');
  }
  if (isConfigCloudManagerFailure(text)) {
    return new Error('Adobe aio CLI is missing Cloud Manager org or program configuration. Confirm your Cloud Manager org/program context and try again.');
  }
  if (isPermissionCloudManagerFailure(text)) {
    return new Error('Adobe Cloud Manager rejected this request. Confirm your account has permission to access the selected Cloud Manager resources.');
  }
  if (text) {
    return new Error(`Cloud Manager command failed: ${text.split('\n')[0]}`);
  }

  return new Error('Cloud Manager command failed.');
}

function extractJsonPayload(text) {
  const cleaned = stripAnsi(text).trim();
  if (!cleaned) return '';

  const directStart = cleaned[0];
  if (directStart === '{' || directStart === '[') {
    return cleaned;
  }

  const firstObject = cleaned.indexOf('{');
  const firstArray = cleaned.indexOf('[');
  const candidates = [firstObject, firstArray].filter(index => index >= 0).sort((a, b) => a - b);

  for (const start of candidates) {
    const snippet = cleaned.slice(start).trim();
    try {
      JSON.parse(snippet);
      return snippet;
    } catch {
      // Try the next candidate.
    }
  }

  return cleaned;
}

function parseJsonOutput(output, label) {
  const jsonText = extractJsonPayload(output);
  try {
    return JSON.parse(jsonText);
  } catch (error) {
    throw new Error(`Cloud Manager returned invalid ${label} data.`);
  }
}

function normalizePrograms(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload.programs)
      ? payload.programs
      : [];

  return list.map((program) => ({
    id: String(program.id ?? program.programId ?? ''),
    name: String(program.name ?? program.programName ?? `Program ${program.id ?? ''}`),
    enabled: Boolean(program.enabled ?? program.isEnabled ?? true)
  })).filter(program => program.id);
}

function normalizeEnvironments(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload.environments)
      ? payload.environments
      : [];

  return list.map((environment) => ({
    id: String(environment.id ?? environment.environmentId ?? ''),
    name: String(environment.name ?? environment.environmentName ?? `Environment ${environment.id ?? ''}`),
    type: String(environment.type ?? environment.environmentType ?? ''),
    status: String(environment.status ?? environment.programStatus ?? '')
  })).filter(environment => environment.id);
}

function normalizeLogOptions(payload) {
  const options = [];
  const seen = new Set();

  function visit(node) {
    if (!node) return;

    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }

    if (typeof node !== 'object') return;

    const service = node.service || node.serviceName || node.tier || node.environmentService;
    const name = node.name || node.logName || node.filename || node.fileName;

    if (service && name) {
      const key = `${service}::${name}`;
      if (!seen.has(key)) {
        seen.add(key);
        options.push({
          service: String(service),
          name: String(name),
          // What the app will route this download to, so the UI can label an
          // option it can analyse instead of listing every name blindly.
          logType: resolveLogTypeFromFileName(name) || 'unknown',
          label: `${service} / ${name}`
        });
      }
    }

    Object.values(node).forEach(visit);
  }

  visit(payload);

  return options.sort((a, b) => a.label.localeCompare(b.label));
}

function validateOutputDirectory(outputDirectory) {
  if (!outputDirectory || !String(outputDirectory).trim()) {
    throw new Error('Output directory is required.');
  }

  const resolved = path.resolve(String(outputDirectory).trim());

  if (!fs.existsSync(resolved)) {
    throw new Error('Output directory does not exist.');
  }

  const stats = fs.statSync(resolved);
  if (!stats.isDirectory()) {
    throw new Error('Output directory must be a directory.');
  }

  return resolved;
}

function getCloudManagerCacheRoot() {
  fs.mkdirSync(CLOUD_MANAGER_CACHE_ROOT, { recursive: true });
  return CLOUD_MANAGER_CACHE_ROOT;
}

/** Home-relative cache path for display, portable across POSIX and Windows. */
function getCloudManagerCacheRootDisplay() {
  const root = getCloudManagerCacheRoot();
  const home = os.homedir();
  if (root === home) return '~';
  if (root.startsWith(`${home}${path.sep}`)) return `~${path.sep}${root.slice(home.length + path.sep.length)}`;
  return root;
}

function getCloudManagerEnvironmentDirectory(programId, environmentId) {
  const safeProgramId = assertSafeCloudManagerArgument(programId, 'program ID');
  const safeEnvironmentId = assertSafeCloudManagerArgument(environmentId, 'environment ID');
  return path.join(
    getCloudManagerCacheRoot(),
    safeProgramId,
    safeEnvironmentId
  );
}

function getCloudManagerCacheIndexPath(programId, environmentId) {
  return path.join(getCloudManagerEnvironmentDirectory(programId, environmentId), CLOUD_MANAGER_CACHE_INDEX);
}

function sanitizeSegment(value) {
  return String(value || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function normalizeCloudManagerTier(service = '') {
  const value = String(service || '').toLowerCase();
  if (value.includes('author')) return 'author';
  if (value.includes('publish')) return 'publish';
  if (value.includes('dispatcher')) return 'dispatcher';
  return sanitizeSegment(value || 'other');
}

function normalizeExtractedDate(value = '') {
  const raw = String(value || '').replace(/_/g, '-');
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (/^\d{2}-\d{2}-\d{4}$/.test(raw)) {
    const [day, month, year] = raw.split('-');
    return `${year}-${month}-${day}`;
  }
  return '';
}

function extractDateFromFileName(fileName = '') {
  const match = String(fileName || '').match(DATE_TOKEN_PATTERN);
  return normalizeExtractedDate(match ? match[1] : '');
}

function getFileDateSegment(filePath) {
  const extracted = extractDateFromFileName(path.basename(filePath));
  if (extracted) return extracted;
  const stats = fs.statSync(filePath);
  return new Date(stats.mtimeMs).toISOString().slice(0, 10);
}

function createTempDownloadDirectory(environmentDirectory) {
  const directory = path.join(environmentDirectory, '.tmp', new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function collectFilesRecursively(directoryPath) {
  const files = [];

  function walk(currentPath) {
    const entries = fs.readdirSync(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  walk(directoryPath);
  return files;
}

function pickNewestFile(files) {
  return [...files].sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] || null;
}

function getAioCommandPreview(args) {
  return ['aio', ...args].join(' ');
}

function parseTailEntry(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line) return null;

  const detectedLogType = detectLogTypeFromLine(line);
  let parsed = null;

  if (detectedLogType === 'error') {
    parsed = parseLine(line);
  } else if (detectedLogType === 'request') {
    parsed = parseRequestLine(line);
  } else if (detectedLogType === 'cdn') {
    parsed = parseCDNLine(line);
  } else if (detectedLogType === 'dispatcher') {
    parsed = parseDispatcherLine(line);
  } else if (detectedLogType === 'httpderror') {
    parsed = parseHttpdErrorLine(line);
  } else if (detectedLogType === 'access') {
    parsed = parseAccessLine(line);
  }

  if (parsed) {
    return {
      ...parsed,
      parsed: true,
      logType: detectedLogType || 'unknown',
      rawLine: line
    };
  }

  return {
    parsed: false,
    logType: detectedLogType || 'unknown',
    rawLine: line,
    message: line
  };
}

function extractDatesFromDownloadedFiles(files = []) {
  return files.map((filePath) => {
    const fileName = path.basename(filePath);
    const stats = fs.statSync(filePath);
    const extractedDate = extractDateFromFileName(fileName);
    return {
      filePath,
      fileName,
      extractedDate,
      modifiedAt: new Date(stats.mtimeMs).toISOString()
    };
  });
}

function moveFileIntoCache(sourcePath, destinationPath) {
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  if (fs.existsSync(destinationPath)) {
    fs.unlinkSync(destinationPath);
  }
  try {
    fs.renameSync(sourcePath, destinationPath);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.copyFileSync(sourcePath, destinationPath);
    fs.unlinkSync(sourcePath);
  }
  return destinationPath;
}

function readCacheIndex(programId, environmentId) {
  const indexPath = getCloudManagerCacheIndexPath(programId, environmentId);
  if (!fs.existsSync(indexPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    return Array.isArray(parsed.files) ? parsed.files : [];
  } catch {
    return [];
  }
}

function writeCacheIndex(programId, environmentId, files = []) {
  const environmentDirectory = getCloudManagerEnvironmentDirectory(programId, environmentId);
  fs.mkdirSync(environmentDirectory, { recursive: true });
  const indexPath = getCloudManagerCacheIndexPath(programId, environmentId);
  fs.writeFileSync(indexPath, JSON.stringify({
    updatedAt: new Date().toISOString(),
    files
  }, null, 2));
}

async function rebuildCloudManagerCacheIndex(programId, environmentId) {
  const environmentDirectory = getCloudManagerEnvironmentDirectory(programId, environmentId);
  fs.mkdirSync(environmentDirectory, { recursive: true });
  const previousEntries = readCacheIndex(programId, environmentId);
  const previousByPath = new Map(previousEntries.map((entry) => [entry.filePath, entry]));
  const files = collectFilesRecursively(environmentDirectory)
    .filter((filePath) => !filePath.includes(`${path.sep}.tmp${path.sep}`))
    .filter(isAllowedLogFile);

  const described = [];
  for (const filePath of files) {
    const stats = fs.statSync(filePath);
    const previous = previousByPath.get(filePath) || {};
    const signature = await detectLogSignature(filePath);
    const relative = path.relative(environmentDirectory, filePath).split(path.sep).filter(Boolean);
    const tier = previous.tier || relative[0] || normalizeCloudManagerTier(previous.service || '');
    const extractedDate = previous.extractedDate || relative[1] || getFileDateSegment(filePath);
    described.push({
      filePath,
      fileName: path.basename(filePath),
      size: stats.size,
      modifiedAt: new Date(stats.mtimeMs).toISOString(),
      extractedDate,
      tier: tier || 'other',
      service: previous.service || tier || 'other',
      logName: previous.logName || path.basename(filePath),
      cached: true,
      logType: signature.logType,
      logFamily: signature.logFamily,
      supported: Boolean(signature.supported),
      unsupportedReason: signature.unsupportedReason || '',
      detectedBy: signature.detectedBy || ''
    });
  }

  described.sort((a, b) => {
    if (b.extractedDate !== a.extractedDate) return String(b.extractedDate).localeCompare(String(a.extractedDate));
    return b.modifiedAt.localeCompare(a.modifiedAt);
  });
  writeCacheIndex(programId, environmentId, described);
  return described;
}

async function getCloudManagerCacheView(programId, environmentId) {
  const environmentDirectory = getCloudManagerEnvironmentDirectory(programId, environmentId);
  const files = await rebuildCloudManagerCacheIndex(programId, environmentId);
  const grouped = {};

  files.forEach((file) => {
    const tier = file.tier || normalizeCloudManagerTier(file.service);
    const date = file.extractedDate || 'Unknown date';
    if (!grouped[tier]) grouped[tier] = {};
    if (!grouped[tier][date]) grouped[tier][date] = [];
    grouped[tier][date].push(file);
  });

  const tierOrder = { author: 0, publish: 1, dispatcher: 2 };
  const tiers = Object.entries(grouped)
    .sort((a, b) => (tierOrder[a[0]] ?? 99) - (tierOrder[b[0]] ?? 99) || a[0].localeCompare(b[0]))
    .map(([tier, dates]) => ({
      tier,
      totalFiles: Object.values(dates).reduce((count, entries) => count + entries.length, 0),
      supportedFiles: Object.values(dates).reduce((count, entries) => count + entries.filter((entry) => entry.supported !== false).length, 0),
      dates: Object.entries(dates)
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([date, entries]) => ({
          date,
          totalFiles: entries.length,
          files: entries.sort((a, b) => a.fileName.localeCompare(b.fileName))
        }))
    }));

  return {
    cacheRoot: getCloudManagerCacheRoot(),
    cacheRootDisplay: getCloudManagerCacheRootDisplay(),
    environmentDirectory,
    tiers,
    summary: {
      totalFiles: files.length,
      supportedFiles: files.filter((file) => file.supported !== false).length,
      tierCount: tiers.length
    }
  };
}

async function fetchProgramsFromCloudManager() {
  const { stdout, stderr } = await execAioCommand(['cloudmanager:list-programs', '--json']);
  return normalizePrograms(parseJsonOutput(stdout || stderr, 'program'));
}

async function fetchEnvironmentsFromCloudManager(programId) {
  const safeProgramId = assertSafeCloudManagerArgument(programId, 'program ID');
  const { stdout, stderr } = await execAioCommand(['cloudmanager:program:list-environments', '--json', '-p', safeProgramId]);
  return normalizeEnvironments(parseJsonOutput(stdout || stderr, 'environment'));
}

async function listAvailableLogOptions(programId, environmentId) {
  const safeProgramId = assertSafeCloudManagerArgument(programId, 'program ID');
  const safeEnvironmentId = assertSafeCloudManagerArgument(environmentId, 'environment ID');
  const { stdout, stderr } = await execAioCommand([
    'cloudmanager:environment:list-available-log-options',
    safeEnvironmentId,
    '--json',
    '-p',
    safeProgramId
  ]);

  return normalizeLogOptions(parseJsonOutput(stdout || stderr, 'log option'));
}

function buildDownloadCommand(options = {}) {
  const environmentId = assertSafeCloudManagerArgument(options.environmentId, 'environment ID');
  const service = assertSafeCloudManagerArgument(options.service, 'service');
  const logName = assertSafeCloudManagerArgument(options.logName, 'log name');
  const programId = assertSafeCloudManagerArgument(options.programId, 'program ID');
  const days = Number(options.days || 1);
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error('Days must be a positive integer.');
  }
  const outputDirectory = String(options.outputDirectory ?? '');
  if (!outputDirectory || /[\r\n\0]/.test(outputDirectory) || outputDirectory.startsWith('-')) {
    throw new Error('Invalid output directory.');
  }
  return [
    'cloudmanager',
    'environment',
    'download-logs',
    environmentId,
    service,
    logName,
    String(days),
    '--programId',
    programId,
    '--outputDirectory',
    outputDirectory
  ];
}

function buildTailCommand(options = {}) {
  const environmentId = assertSafeCloudManagerArgument(options.environmentId, 'environment ID');
  const service = assertSafeCloudManagerArgument(options.service, 'service');
  const logName = assertSafeCloudManagerArgument(options.logName, 'log name');
  const args = [
    'cloudmanager:environment:tail-log',
    environmentId,
    service,
    logName
  ];

  if (options.programId) {
    args.push('--programId', assertSafeCloudManagerArgument(options.programId, 'program ID'));
  }

  if (options.imsContextName) {
    args.push('--imsContextName', assertSafeCloudManagerContextName(options.imsContextName));
  }

  return args;
}

function getTailSelectionKey(selection = {}) {
  return `${String(selection.service || '')}::${String(selection.logName || '')}`;
}

function getTailSelectionLabel(selection = {}) {
  return `${String(selection.service || '')}/${String(selection.logName || '')}`;
}

async function downloadLogs(options) {
  const programId = assertSafeCloudManagerArgument(options.programId, 'program ID');
  const environmentId = assertSafeCloudManagerArgument(options.environmentId, 'environment ID');
  const service = assertSafeCloudManagerArgument(options.service, 'service');
  const logName = assertSafeCloudManagerArgument(options.logName, 'log name');
  const environmentDirectory = getCloudManagerEnvironmentDirectory(programId, environmentId);
  fs.mkdirSync(environmentDirectory, { recursive: true });
  const days = Number(options.days || 1);

  if (!Number.isInteger(days) || days <= 0) {
    throw new Error('Days must be a positive integer.');
  }

  const runDirectory = createTempDownloadDirectory(environmentDirectory);
  const downloadCommand = buildDownloadCommand({
    ...options,
    programId,
    environmentId,
    service,
    logName,
    days,
    outputDirectory: runDirectory
  });
  try {
    await execAioCommand(downloadCommand);

    const downloadedFiles = collectFilesRecursively(runDirectory).filter(isAllowedLogFile);
    if (!downloadedFiles.length) {
      throw new Error('Cloud Manager did not produce any downloadable log files.');
    }

    const cacheTier = normalizeCloudManagerTier(service);
    const cachedFiles = downloadedFiles.map((filePath) => {
      const dateSegment = getFileDateSegment(filePath);
      const destinationPath = path.join(
        environmentDirectory,
        cacheTier,
        sanitizeSegment(dateSegment || 'unknown-date'),
        path.basename(filePath)
      );
      return moveFileIntoCache(filePath, destinationPath);
    });

    const previousEntries = readCacheIndex(programId, environmentId);
    const entryMap = new Map(previousEntries.map((entry) => [entry.filePath, entry]));
    cachedFiles.forEach((filePath) => {
      const fileName = path.basename(filePath);
      const existing = entryMap.get(filePath) || {};
      entryMap.set(filePath, {
        ...existing,
        filePath,
        fileName,
        extractedDate: existing.extractedDate || extractDateFromFileName(fileName),
        tier: cacheTier,
        service,
        logName,
        cached: true
      });
    });
    writeCacheIndex(programId, environmentId, Array.from(entryMap.values()));

    const analyzedFile = pickNewestFile(cachedFiles);

    return {
      cacheRoot: getCloudManagerCacheRoot(),
      cacheRootDisplay: getCloudManagerCacheRootDisplay(),
      outputDirectory: environmentDirectory,
      environmentDirectory,
      downloadedFiles: cachedFiles,
      analyzedFile,
      fileDates: extractDatesFromDownloadedFiles(cachedFiles),
      commandPreview: getAioCommandPreview(downloadCommand)
    };
  } finally {
    fs.rmSync(runDirectory, { recursive: true, force: true });
  }
}

async function describeDownloadedFiles(download) {
  const fileDates = Array.isArray(download.fileDates) ? download.fileDates : [];
  const items = [];

  for (const filePath of download.downloadedFiles || []) {
    const signature = await detectLogSignature(filePath);
    const fileDate = fileDates.find((entry) => entry.filePath === filePath) || {};
    items.push({
      filePath,
      fileName: path.basename(filePath),
      extractedDate: fileDate.extractedDate || '',
      modifiedAt: fileDate.modifiedAt || '',
      logType: signature.logType,
      logFamily: signature.logFamily,
      supported: Boolean(signature.supported),
      unsupportedReason: signature.unsupportedReason || '',
      detectedBy: signature.detectedBy || ''
    });
  }

  return items;
}

function createCloudManagerTailSession(options = {}, handlers = {}) {
  const commandArgs = buildTailCommand(options);
  const sourceKey = getTailSelectionKey(options);
  const sourceLabel = getTailSelectionLabel(options);
  let child = null;
  let stopped = false;
  let stopEmitted = false;

  const emitStatus = (status, message = '') => {
    if (typeof handlers.onStatus === 'function') {
      handlers.onStatus({
        status,
        message,
        source: 'cloudmanager',
        sourceKey,
        sourceLabel,
        commandPreview: getAioCommandPreview(commandArgs)
      });
    }
  };

  const emitEntry = (entry) => {
    if (entry && typeof handlers.onEntry === 'function') {
      handlers.onEntry(entry);
    }
  };

  const emitError = (error) => {
    if (typeof handlers.onError === 'function') {
      handlers.onError(error);
    }
  };

  const emitStopped = () => {
    if (stopEmitted) return;
    stopEmitted = true;
    if (typeof handlers.onStopped === 'function') {
      handlers.onStopped({ source: 'cloudmanager' });
    }
  };

  const parseAndEmit = (line) => {
    const entry = parseTailEntry(line);
    if (entry) {
      emitEntry({
        ...entry,
        source: 'cloudmanager',
        sourceKey,
        sourceLabel,
        service: String(options.service || ''),
        logName: String(options.logName || '')
      });
    }
  };

  return {
    commandArgs,
    commandPreview: getAioCommandPreview(commandArgs),
    source: 'cloudmanager',
    sourceKey,
    sourceLabel,
    start() {
      if (child) return;

      if (process.env.MOCK_AIO === 'true') {
        emitStatus('starting', 'Starting Mock Cloud Manager live tail...');
        setTimeout(() => {
          if (stopped) return;
          emitStatus('running', 'Mock Cloud Manager live tail connected.');
          
          let mockInterval = setInterval(() => {
            if (stopped) {
              clearInterval(mockInterval);
              return;
            }
            const ts = new Date().toISOString().replace('T', ' ').replace('Z', '').slice(0, 19);
            const mockLine = `${ts} [mock-thread] *INFO* [com.example.Mock] Periodic mock entry from CI session`;
            parseAndEmit(mockLine);
          }, 2000);
        }, 500);
        return;
      }

      emitStatus('starting', 'Starting Cloud Manager live tail...');
      child = crossSpawn(AIO_BINARY, commandArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });

      const stdoutRl = readline.createInterface({ input: child.stdout });
      stdoutRl.on('line', parseAndEmit);

      let stderrOutput = '';
      const stderrRl = readline.createInterface({ input: child.stderr });
      stderrRl.on('line', (line) => {
        const text = String(line || '').trim();
        if (!text) return;
        stderrOutput += `${stderrOutput ? '\n' : ''}${text}`;
        emitStatus('running', text);
      });

      child.once('spawn', () => {
        emitStatus('running', 'Cloud Manager live tail connected.');
      });

      child.once('error', (error) => {
        if (stopped) {
          emitStopped();
          return;
        }
        emitError(createCloudManagerError(error, stderrOutput));
        emitStopped();
      });

      child.once('close', (code, signal) => {
        child = null;
        stdoutRl.close();
        stderrRl.close();

        if (stopped) {
          emitStopped();
          return;
        }

        if (code === 0 || signal === 'SIGTERM' || signal === 'SIGINT') {
          emitStopped();
          return;
        }

        emitError(createCloudManagerError({ message: `Process exited with code ${code}` }, stderrOutput));
        emitStopped();
      });
    },
    stop() {
      stopped = true;
      if (child && !child.killed) {
        child.kill('SIGTERM');
      } else {
        emitStopped();
      }
    }
  };
}

function createCloudManagerTailGroupSession(options = {}, handlers = {}) {
  const selections = Array.isArray(options.selections) ? options.selections : [];
  if (!selections.length) {
    throw new Error('At least one Cloud Manager log selection is required for tailing.');
  }

  const sessions = new Map();
  const sessionStates = new Map();
  let stopped = false;
  let stopEmitted = false;

  const emitStatus = (status, message = '', extra = {}) => {
    if (typeof handlers.onStatus !== 'function') return;
    handlers.onStatus({
      status,
      message,
      source: 'cloudmanager',
      totalSources: selections.length,
      ...extra
    });
  };

  const emitError = (error, extra = {}) => {
    if (typeof handlers.onError !== 'function') return;
    handlers.onError(error, { source: 'cloudmanager', totalSources: selections.length, ...extra });
  };

  const emitStopped = () => {
    if (stopEmitted) return;
    stopEmitted = true;
    if (typeof handlers.onStopped === 'function') {
      handlers.onStopped({ source: 'cloudmanager', totalSources: selections.length });
    }
  };

  const updateAggregateStatus = () => {
    const values = Array.from(sessionStates.values());
    const idle = values.filter((state) => state.status === 'idle').length;
    const running = values.filter((state) => state.status === 'running').length;
    const failed = values.filter((state) => state.status === 'failed').length;
    const starting = values.filter((state) => state.status === 'starting').length;
    const stoppedCount = values.filter((state) => state.status === 'stopped').length;

    if (!stopped && (running || starting)) {
      const status = failed > 0 ? 'partial' : (starting > 0 ? 'starting' : 'running');
      const parts = [];
      if (running) parts.push(`${running} running`);
      if (starting) parts.push(`${starting} starting`);
      if (failed) parts.push(`${failed} failed`);
      emitStatus(status, `Cloud Manager live tail: ${parts.join(', ')}.`, { runningSources: running, failedSources: failed, stoppedSources: stoppedCount });
    }

    if (!stopped && idle === 0 && running === 0 && starting === 0) {
      emitStopped();
    }
  };

  selections.forEach((selection) => {
    const normalized = {
      ...options,
      service: selection.service,
      logName: selection.logName
    };
    const sourceKey = getTailSelectionKey(normalized);
    const sourceLabel = getTailSelectionLabel(normalized);
    sessionStates.set(sourceKey, { status: 'idle', sourceKey, sourceLabel });

    const session = createCloudManagerTailSession(normalized, {
      onStatus: (status) => {
        if (stopped) return;
        const nextStatus = status.status === 'starting' ? 'starting' : 'running';
        sessionStates.set(sourceKey, { status: nextStatus, sourceKey, sourceLabel });
        emitStatus(status.status, status.message, {
          sourceKey,
          sourceLabel,
          commandPreview: status.commandPreview
        });
        updateAggregateStatus();
      },
      onEntry: (entry) => {
        if (stopped) return;
        if (typeof handlers.onEntry === 'function') {
          handlers.onEntry(entry);
        }
      },
      onError: (error) => {
        if (stopped) return;
        sessionStates.set(sourceKey, { status: 'failed', sourceKey, sourceLabel });
        emitError(error, { sourceKey, sourceLabel });
        updateAggregateStatus();
      },
      onStopped: () => {
        const current = sessionStates.get(sourceKey);
        if (!current || current.status !== 'failed') {
          sessionStates.set(sourceKey, { status: 'stopped', sourceKey, sourceLabel });
        }
        updateAggregateStatus();
      }
    });

    sessions.set(sourceKey, session);
  });

  return {
    source: 'cloudmanager',
    totalSources: selections.length,
    selections: selections.map((selection) => ({
      ...selection,
      sourceKey: getTailSelectionKey(selection),
      sourceLabel: getTailSelectionLabel(selection)
    })),
    start() {
      emitStatus('starting', `Starting Cloud Manager live tail for ${selections.length} log${selections.length === 1 ? '' : 's'}...`);
      sessions.forEach((session) => session.start());
    },
    stop() {
      stopped = true;
      sessions.forEach((session) => session.stop());
      emitStopped();
    }
  };
}

function getEstimatedDateRange(days = 1) {
  const parsedDays = Number(days || 1);
  const now = new Date();
  const start = new Date(now);
  start.setDate(now.getDate() - Math.max(parsedDays - 1, 0));
  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: now.toISOString().slice(0, 10),
    label: `Estimated range: ${start.toISOString().slice(0, 10)} to ${now.toISOString().slice(0, 10)}`
  };
}

module.exports = {
  mockAioExecution,
  buildDownloadCommand,
  buildTailCommand,
  getAioCommandPreview,
  getEstimatedDateRange,
  fetchProgramsFromCloudManager,
  fetchEnvironmentsFromCloudManager,
  listAvailableLogOptions,
  downloadLogs,
  createCloudManagerTailSession,
  createCloudManagerTailGroupSession,
  describeDownloadedFiles,
  validateOutputDirectory,
  getCloudManagerCacheRoot,
  getCloudManagerCacheRootDisplay,
  getCloudManagerEnvironmentDirectory,
  getCloudManagerCacheView
};

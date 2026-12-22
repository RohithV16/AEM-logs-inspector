const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

jest.mock('os', () => {
  const actualOs = jest.requireActual('os');
  return {
    ...actualOs,
    homedir: () => actualOs.tmpdir()
  };
});

jest.mock('cross-spawn', () => jest.fn());

const crossSpawn = require('cross-spawn');
const {
  getAioCommandPreview,
  getEstimatedDateRange,
  validateOutputDirectory,
  buildDownloadCommand,
  buildTailCommand,
  downloadLogs,
  describeDownloadedFiles,
  fetchProgramsFromCloudManager,
  fetchEnvironmentsFromCloudManager,
  listAvailableLogOptions,
  createCloudManagerTailSession,
  createCloudManagerTailGroupSession
} = require('../../src/services/cloudManagerService');

function createMockProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.kill = jest.fn((signal = 'SIGTERM') => {
    proc.killed = true;
    proc.emit('close', null, signal);
  });
  return proc;
}

function mockAioResult(stdout = '', stderr = '', code = 0) {
  crossSpawn.mockImplementationOnce(() => {
    const proc = createMockProcess();
    process.nextTick(() => {
      if (stdout) proc.stdout.write(stdout);
      if (stderr) proc.stderr.write(stderr);
      proc.emit('close', code, null);
    });
    return proc;
  });
}

describe('cloudManagerService', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-test-'));
    crossSpawn.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('getAioCommandPreview', () => {
    test('builds command preview with aio prefix', () => {
      expect(getAioCommandPreview(['cloudmanager:list-programs'])).toBe('aio cloudmanager:list-programs');
    });

    test('handles multiple arguments', () => {
      expect(getAioCommandPreview(['config', 'get', 'key'])).toBe('aio config get key');
    });
  });

  describe('getEstimatedDateRange', () => {
    test('returns object with startDate, endDate, and label', () => {
      const result = getEstimatedDateRange(3);
      expect(result).toHaveProperty('startDate');
      expect(result).toHaveProperty('endDate');
      expect(result).toHaveProperty('label');
    });

    test('uses default days of 1 when not specified', () => {
      const result = getEstimatedDateRange();
      expect(result.startDate).toBeTruthy();
      expect(result.endDate).toBeTruthy();
    });
  });

  describe('validateOutputDirectory', () => {
    test('returns resolved path for valid directory', () => {
      const result = validateOutputDirectory(tempDir);
      expect(result).toBe(tempDir);
    });

    test('throws error for empty path', () => {
      expect(() => validateOutputDirectory('')).toThrow('Output directory is required');
      expect(() => validateOutputDirectory(null)).toThrow('Output directory is required');
      expect(() => validateOutputDirectory(undefined)).toThrow('Output directory is required');
    });

    test('throws error for non-existent directory', () => {
      expect(() => validateOutputDirectory('/nonexistent/path/abc')).toThrow('does not exist');
    });
  });

  describe('buildDownloadCommand', () => {
    test('builds command with all required elements', () => {
      const result = buildDownloadCommand({
        environmentId: 'env123',
        service: 'author',
        logName: 'error.log',
        days: 2,
        programId: 'prog456',
        outputDirectory: '/tmp/logs'
      });
      expect(result).toContain('cloudmanager');
      expect(result).toContain('download-logs');
      expect(result).toContain('env123');
      expect(result).toContain('author');
      expect(result).toContain('error.log');
      expect(result).toContain('--programId');
      expect(result).toContain('prog456');
      expect(result).toContain('2');
    });
  });

  describe('buildTailCommand', () => {
    test('builds tail command with required arguments', () => {
      expect(buildTailCommand({
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror'
      })).toEqual([
        'cloudmanager:environment:tail-log',
        'env123',
        'author',
        'aemerror'
      ]);
    });

    test('includes optional program and ims context flags', () => {
      expect(buildTailCommand({
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror',
        programId: 'prog456',
        imsContextName: 'alternate'
      })).toEqual([
        'cloudmanager:environment:tail-log',
        'env123',
        'author',
        'aemerror',
        '--programId',
        'prog456',
        '--imsContextName',
        'alternate'
      ]);
    });
  });

  describe('input validation before invoking aio', () => {
    test.each(['--projectId', 'prog; rm -rf /', '../escape', 'prog id', ''])(
      'rejects unsafe program id %p',
      async (value) => {
        await expect(fetchEnvironmentsFromCloudManager(value)).rejects.toThrow('Invalid Cloud Manager program ID.');
        await expect(listAvailableLogOptions(value, 'env123')).rejects.toThrow('Invalid Cloud Manager program ID.');
        expect(crossSpawn).not.toHaveBeenCalled();
      }
    );

    test('rejects unsafe environment, service, and log names before spawning', async () => {
      await expect(listAvailableLogOptions('prog123', '--flag')).rejects.toThrow('Invalid Cloud Manager environment ID.');
      expect(() => buildDownloadCommand({
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror;rm',
        days: 1,
        programId: 'prog456',
        outputDirectory: '/tmp/logs'
      })).toThrow('Invalid Cloud Manager log name.');
      expect(() => buildTailCommand({
        environmentId: 'env123',
        service: '--service',
        logName: 'aemerror'
      })).toThrow('Invalid Cloud Manager service.');
      expect(() => buildTailCommand({
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror',
        imsContextName: 'bad\ncontext'
      })).toThrow('Invalid Cloud Manager IMS context name.');
      expect(crossSpawn).not.toHaveBeenCalled();
    });

    test('rejects unsafe ids and days fields during download before touching the cache', async () => {
      await expect(downloadLogs({
        days: 1,
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror',
        programId: '../prog'
      })).rejects.toThrow('Invalid Cloud Manager program ID.');

      expect(() => buildDownloadCommand({
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror',
        days: '1;rm',
        programId: 'prog456',
        outputDirectory: '/tmp/logs'
      })).toThrow('Days must be a positive integer.');
      expect(crossSpawn).not.toHaveBeenCalled();
    });
  });

  describe('downloadLogs', () => {
    test('validates days must be positive integer', async () => {
      await expect(downloadLogs({
        days: -1,
        environmentId: 'env',
        service: 'author',
        logName: 'error',
        programId: 'prog'
      })).rejects.toThrow('Days must be a positive integer');
    });

    test('throws error when no log files produced', async () => {
      mockAioResult('', '');

      await expect(downloadLogs({
        days: 1,
        environmentId: 'env',
        service: 'author',
        logName: 'error',
        programId: 'prog'
      })).rejects.toThrow('did not produce any downloadable log files');
    });
  });

  describe('describeDownloadedFiles', () => {
    test('processes downloaded files and returns file descriptions', async () => {
      const errorLog = path.join(tempDir, 'error.log');
      fs.writeFileSync(errorLog, '04.04.2026 00:00:00.000 [thread] *ERROR* [com.example.Logger] Test error\n');

      const result = await describeDownloadedFiles({
        downloadedFiles: [errorLog],
        fileDates: [{ filePath: errorLog, fileName: 'error.log', extractedDate: '2026-04-04' }]
      });

      expect(result).toHaveLength(1);
      expect(result[0].filePath).toBe(errorLog);
      expect(result[0].fileName).toBe('error.log');
      expect(result[0].extractedDate).toBe('2026-04-04');
    });
  });

  describe('fetchProgramsFromCloudManager', () => {
    test('maps a failed aio process to a normalized Cloud Manager error', async () => {
      mockAioResult('', 'auth:login required', 1);

      await expect(fetchProgramsFromCloudManager()).rejects.toThrow(/aio auth:login/i);
    });

    test('fetches and normalizes programs', async () => {
      mockAioResult('{"programs": [{"id": "123", "name": "Test"}]}');

      const result = await fetchProgramsFromCloudManager();
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('123');
      expect(result[0].name).toBe('Test');
    });
  });

  describe('fetchEnvironmentsFromCloudManager', () => {
    test('fetches and normalizes environments', async () => {
      mockAioResult('{"environments": [{"id": "env1", "name": "Dev"}]}');

      const result = await fetchEnvironmentsFromCloudManager('123');
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('env1');
    });
  });

  describe('listAvailableLogOptions', () => {
    test('fetches and normalizes log options', async () => {
      mockAioResult(JSON.stringify([{ service: 'author', name: 'aemerror' }]));

      const result = await listAvailableLogOptions('prog123', 'env456');
      expect(result).toHaveLength(1);
      expect(result[0].service).toBe('author');
      expect(result[0].name).toBe('aemerror');
    });
  });

  describe('createCloudManagerTailSession', () => {
    test('emits parsed tail entries and stops cleanly', async () => {
      const proc = createMockProcess();
      crossSpawn.mockReturnValue(proc);
      const onStatus = jest.fn();
      const onEntry = jest.fn();
      const onStopped = jest.fn();

      const session = createCloudManagerTailSession({
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror',
        programId: 'prog456'
      }, { onStatus, onEntry, onStopped });

      session.start();
      proc.emit('spawn');
      proc.stdout.write('29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Logger] Tail error\n');
      await new Promise((resolve) => setImmediate(resolve));

      expect(crossSpawn).toHaveBeenCalledWith('aio', [
        'cloudmanager:environment:tail-log',
        'env123',
        'author',
        'aemerror',
        '--programId',
        'prog456'
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ status: 'running' }));
      expect(onEntry).toHaveBeenCalledWith(expect.objectContaining({
        parsed: true,
        logType: 'error',
        level: 'ERROR',
        rawLine: expect.stringContaining('Tail error')
      }));

      session.stop();
      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(onStopped).toHaveBeenCalled();
    });

    test('maps aio failures to normalized Cloud Manager errors', async () => {
      const proc = createMockProcess();
      crossSpawn.mockReturnValue(proc);
      const onError = jest.fn();
      const onStopped = jest.fn();

      const session = createCloudManagerTailSession({
        environmentId: 'env123',
        service: 'author',
        logName: 'aemerror'
      }, { onError, onStopped });

      session.start();
      proc.stderr.write('auth:login required\n');
      proc.emit('close', 1, null);
      await new Promise((resolve) => setImmediate(resolve));

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('aio auth:login')
      }));
      expect(onStopped).toHaveBeenCalled();
    });
  });

  describe('createCloudManagerTailGroupSession', () => {
    test('starts one tail session per selection and forwards source metadata', async () => {
      const procA = createMockProcess();
      const procB = createMockProcess();
      crossSpawn.mockReturnValueOnce(procA).mockReturnValueOnce(procB);

      const onEntry = jest.fn();
      const onStatus = jest.fn();
      const onStopped = jest.fn();
      const session = createCloudManagerTailGroupSession({
        environmentId: 'env123',
        programId: 'prog456',
        selections: [
          { service: 'author', logName: 'aemerror' },
          { service: 'publish', logName: 'aemerror' }
        ]
      }, { onEntry, onStatus, onStopped });

      session.start();
      procA.emit('spawn');
      procB.emit('spawn');
      procA.stdout.write('29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Author] Author error\n');
      procB.stdout.write('29.03.2026 14:30:15.124 [qtp-2] *ERROR* [com.example.Publish] Publish error\n');
      await new Promise((resolve) => setImmediate(resolve));

      expect(crossSpawn).toHaveBeenNthCalledWith(1, 'aio', [
        'cloudmanager:environment:tail-log',
        'env123',
        'author',
        'aemerror',
        '--programId',
        'prog456'
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      expect(crossSpawn).toHaveBeenNthCalledWith(2, 'aio', [
        'cloudmanager:environment:tail-log',
        'env123',
        'publish',
        'aemerror',
        '--programId',
        'prog456'
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      expect(onEntry).toHaveBeenCalledWith(expect.objectContaining({
        sourceLabel: 'author/aemerror',
        service: 'author',
        logName: 'aemerror'
      }));
      expect(onEntry).toHaveBeenCalledWith(expect.objectContaining({
        sourceLabel: 'publish/aemerror',
        service: 'publish',
        logName: 'aemerror'
      }));
      expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({
        totalSources: 2
      }));

      session.stop();
      expect(procA.kill).toHaveBeenCalledWith('SIGTERM');
      expect(procB.kill).toHaveBeenCalledWith('SIGTERM');
      expect(onStopped).toHaveBeenCalled();
    });

    test('keeps remaining sources running after one source fails', async () => {
      const procA = createMockProcess();
      const procB = createMockProcess();
      crossSpawn.mockReturnValueOnce(procA).mockReturnValueOnce(procB);

      const onError = jest.fn();
      const onStatus = jest.fn();
      const onStopped = jest.fn();
      const session = createCloudManagerTailGroupSession({
        environmentId: 'env123',
        selections: [
          { service: 'author', logName: 'aemerror' },
          { service: 'publish', logName: 'aemerror' }
        ]
      }, { onError, onStatus, onStopped });

      session.start();
      procA.emit('spawn');
      procB.emit('spawn');
      procA.stderr.write('auth:login required\n');
      procA.emit('close', 1, null);
      await new Promise((resolve) => setImmediate(resolve));

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining('aio auth:login')
      }), expect.objectContaining({
        sourceLabel: 'author/aemerror'
      }));
      expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({
        status: 'partial'
      }));
      expect(onStopped).not.toHaveBeenCalled();

      procB.emit('close', null, 'SIGTERM');
      await new Promise((resolve) => setImmediate(resolve));
      expect(onStopped).toHaveBeenCalled();
    });

    test('does not stop the group while another source is still idle', async () => {
      const procA = createMockProcess();
      const procB = createMockProcess();
      crossSpawn.mockReturnValueOnce(procA).mockReturnValueOnce(procB);

      const onError = jest.fn();
      const onStopped = jest.fn();
      const session = createCloudManagerTailGroupSession({
        environmentId: 'env123',
        selections: [
          { service: 'author', logName: 'aemerror' },
          { service: 'publish', logName: 'aemerror' }
        ]
      }, { onError, onStopped });

      session.start();
      procA.emit('spawn');
      procA.stderr.write('auth:login required\n');
      procA.emit('close', 1, null);
      await new Promise((resolve) => setImmediate(resolve));

      expect(onError).toHaveBeenCalled();
      expect(onStopped).not.toHaveBeenCalled();

      procB.emit('spawn');
      procB.emit('close', null, 'SIGTERM');
      await new Promise((resolve) => setImmediate(resolve));

      expect(onStopped).toHaveBeenCalled();
    });

    test('ignores late entries after the group session is stopped', async () => {
      const procA = createMockProcess();
      const procB = createMockProcess();
      crossSpawn.mockReturnValueOnce(procA).mockReturnValueOnce(procB);

      const onEntry = jest.fn();
      const onStopped = jest.fn();
      const session = createCloudManagerTailGroupSession({
        environmentId: 'env123',
        selections: [
          { service: 'author', logName: 'aemerror' },
          { service: 'publish', logName: 'aemerror' }
        ]
      }, { onEntry, onStopped });

      session.start();
      procA.emit('spawn');
      procB.emit('spawn');

      session.stop();
      expect(onStopped).toHaveBeenCalled();

      procA.stdout.write('29.03.2026 14:30:15.123 [qtp-1] *ERROR* [com.example.Author] Buffered author error\n');
      procB.stdout.write('29.03.2026 14:30:15.124 [qtp-2] *ERROR* [com.example.Publish] Buffered publish error\n');
      await new Promise((resolve) => setImmediate(resolve));

      expect(onEntry).not.toHaveBeenCalled();
    });
  });
});

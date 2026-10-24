const { parseArgs, parseFlags, printAnalysisPayload } = require('../../src/index');

describe('CLI argument parsing', () => {
  test('parses cloudmanager analyze mode', () => {
    expect(parseArgs(['cloudmanager', 'analyze', '--programId', 'p1'])).toEqual({
      mode: 'cloudmanager',
      action: 'analyze',
      flags: { programId: 'p1' }
    });
  });

  test('parses cloudmanager tail mode', () => {
    expect(parseArgs(['cloudmanager', 'tail', '--environmentId', 'e1', '--service', 'author', '--logName', 'aemerror'])).toEqual({
      mode: 'cloudmanager',
      action: 'tail',
      flags: {
        environmentId: 'e1',
        service: 'author',
        logName: 'aemerror'
      }
    });
  });

  test('parses local analyze mode', () => {
    expect(parseArgs(['analyze', '/tmp/error.log'])).toEqual({
      mode: 'local',
      filePath: '/tmp/error.log'
    });
  });

  test('parses flags with booleans', () => {
    expect(parseFlags(['--foo', 'bar', '--verbose'])).toEqual({
      foo: 'bar',
      verbose: true
    });
  });
});

describe('CLI printAnalysisPayload', () => {
  let logs;
  let originalLog;

  beforeEach(() => {
    logs = [];
    originalLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
  });

  afterEach(() => {
    console.log = originalLog;
  });

  test('prints dispatcher analysis summary', () => {
    const payload = {
      logType: 'dispatcher',
      summary: {
        totalEvents: 100,
        totalRequests: 80,
        totalErrors: 5,
        totalWarnings: 10,
        allowedRequests: 70,
        blockedRequests: 10,
        cacheHits: 50,
        cacheMisses: 30,
        cacheHitRatio: 62.5
      },
      filterRules: {
        allowed: 70,
        blocked: 10
      },
      topUrls: [
        { url: '/content/home.html', count: 40 }
      ],
      slowestRequests: [
        { url: '/content/slow.html', responseTime: 2500 }
      ]
    };

    printAnalysisPayload(payload);
    const output = logs.join('\n');

    expect(output).toContain('Total Events:    100');
    expect(output).toContain('Total Requests:  80');
    expect(output).toContain('Total Errors:    5');
    expect(output).toContain('Total Warnings:  10');
    expect(output).toContain('Allowed:         70');
    expect(output).toContain('Blocked:         10');
    expect(output).toContain('Hits:            50');
    expect(output).toContain('Misses:          30');
    expect(output).toContain('Hit Ratio:       62.5%');
    expect(output).toContain('1. [40x] /content/home.html');
    expect(output).toContain('1. [2500ms] /content/slow.html');
  });

  test('prints httpderror analysis summary', () => {
    const payload = {
      logType: 'httpderror',
      summary: {
        totalEntries: 50,
        totalErrors: 15,
        totalWarnings: 20,
        totalNotices: 15
      },
      errorCodes: [
        { code: 'AH00898', count: 10 }
      ],
      modules: [
        { module: 'proxy', count: 25 }
      ],
      groupedMessages: [
        { message: 'DNS lookup failure for backend.example.com', count: 10 }
      ]
    };

    printAnalysisPayload(payload);
    const output = logs.join('\n');

    expect(output).toContain('Total Entries:   50');
    expect(output).toContain('Total Errors:    15');
    expect(output).toContain('Total Warnings:  20');
    expect(output).toContain('Total Notices:   15');
    expect(output).toContain('1. [10x] AH00898');
    expect(output).toContain('1. [25x] proxy');
    expect(output).toContain('1. [10x] DNS lookup failure');
  });
});

const { spawnSync } = require('child_process');
const path = require('path');
const { parseArgs } = require('../../src/index');

const CLI = path.join(__dirname, '..', '..', 'src', 'index.js');
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'apache_error.log');

function runCli(argv) {
  return spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' });
}

describe('CLI usage and error messages', () => {
  test('`analyze` without a path prints usage instead of analysing a file named "analyze"', () => {
    // Before: the subcommand word was taken as the file path, so the CLI
    // reported "Invalid file type. Only .log, .txt, .gz and .zip files are
    // allowed." — the extension rule, not the missing-argument the user made.
    const result = runCli(['analyze']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage:');
    expect(result.stderr).not.toContain('Invalid file type');
  });

  test('a bare usage error and a missing-path usage error look the same', () => {
    const noArgs = runCli([]);
    const noPath = runCli(['analyze']);

    expect(noArgs.status).toBe(noPath.status);
    expect(noArgs.stderr).toContain('Usage:');
    expect(noPath.stderr).toContain('npx aem-log-analyzer <path-to-log-file>');
  });

  test('a bare `cloudmanager` prints usage instead of analysing a file named "cloudmanager"', () => {
    // Before: no action fell through to the local branch, so the subcommand
    // word became the path and the CLI answered "Invalid file type. Only .log,
    // .txt, .gz and .zip files are allowed." — same defect as `analyze` with no
    // path.
    const result = runCli(['cloudmanager']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage:');
    expect(result.stderr).not.toContain('Invalid file type');
  });

  test('a mistyped `cloudmanager` action names the bad action and the expected ones', () => {
    const result = runCli(['cloudmanager', 'statu']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown cloudmanager action: "statu"');
    expect(result.stderr).toContain('Expected "analyze" or "tail"');
    expect(result.stderr).not.toContain('Invalid file type');
  });

  test('`cloudmanager analyze` without flags still reports the missing flags', () => {
    const result = runCli(['cloudmanager', 'analyze']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Missing required flags: --programId');
  });

  test('`dashboard` is a subcommand and does not fall through to the local branch', () => {
    expect(parseArgs(['dashboard'])).toEqual({ mode: 'dashboard' });
  });

  test('`analyze <file>` still analyses the file', () => {
    const result = runCli(['analyze', FIXTURE]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Analyzing:');
    expect(result.stdout).toContain('Total Entries:');
  });
});

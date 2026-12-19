const { spawnSync } = require('child_process');
const path = require('path');

const CLI = path.join(__dirname, '..', '..', 'src', 'index.js');
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'apache_error_legacy_2_2.log');

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

describe('CLI httpd error output', () => {
  test('the recurring-messages section does not claim every row is an error', () => {
    const result = runCli([FIXTURE]);
    expect(result.status).toBe(0);

    // The fixture mixes two [error] records with a [warn] and a [notice];
    // groupedMessages is level-agnostic, so the heading must not say "Errors".
    expect(result.stdout).toContain('--- Top Recurring Messages ---');
    expect(result.stdout).not.toContain('--- Top Recurring Errors ---');
    expect(result.stdout).toContain('caught SIGTERM, shutting down');
    expect(result.stdout).toContain('pid file /var/run/httpd.pid overwritten');
  });

  test('an Apache 2.2 error log reports the httpderror summary, not a dispatcher one', () => {
    const result = runCli([FIXTURE]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Total Entries:   4');
    expect(result.stdout).toContain('Total Errors:    2');
    expect(result.stdout).not.toContain('Total Events:');
  });
});

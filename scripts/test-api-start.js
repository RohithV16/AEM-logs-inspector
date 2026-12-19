/* Cross-platform runner for `npm run test:api:start`: starts the dashboard
   server, waits for port 3000, runs the API smoke script, then shuts the server
   down. Uses Node's child_process instead of POSIX shell `&`/`kill` syntax. */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const fileName = process.argv[2] || path.join('tests', 'fixtures', 'author_aemerror.log');
const filePath = path.resolve(process.cwd(), fileName);
const BASE_URL = 'http://localhost:3000';

function waitForServer(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      const req = http.get(`${BASE_URL}/`, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() < deadline) {
          setTimeout(poll, 200);
        } else {
          reject(new Error('Dashboard server did not start within 15 seconds.'));
        }
      });
      req.setTimeout(1000, () => req.destroy());
    };
    poll();
  });
}

async function main() {
  const server = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, NO_OPEN_BROWSER: '1' },
    stdio: 'ignore'
  });

  let testProcess = null;
  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (testProcess && !testProcess.killed) testProcess.kill();
    if (server && !server.killed) server.kill();
    process.exitCode = code;
  };

  process.once('SIGINT', () => shutdown(130));
  process.once('SIGTERM', () => shutdown(143));
  server.once('error', (error) => {
    console.error(`Failed to start dashboard server: ${error.message}`);
    shutdown(1);
  });

  await waitForServer();

  const exitCode = await new Promise((resolve) => {
    testProcess = spawn(process.execPath, [path.join(ROOT, 'scripts', 'test-api.js'), filePath], {
      cwd: ROOT,
      stdio: 'inherit'
    });
    testProcess.once('error', (error) => {
      console.error(`Failed to run API smoke script: ${error.message}`);
      resolve(1);
    });
    testProcess.once('close', (code) => resolve(code === null ? 1 : code));
  });

  shutdown(exitCode);
  setImmediate(() => process.exit(process.exitCode || 0));
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});

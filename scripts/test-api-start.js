/* Cross-platform runner for `npm run test:api:start`: starts the dashboard
   server, waits for port 3000, runs the API smoke suite in-process, then shuts
   the server down. The user-supplied log path is never passed as a child
   process argument. */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { runApiSmokeTests } = require('./test-api');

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
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    console.error(`Log file not found or not a file: ${filePath}`);
    process.exitCode = 1;
    return;
  }

  const server = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, NO_OPEN_BROWSER: '1' },
    stdio: 'ignore'
  });

  let shuttingDown = false;
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (server && !server.killed) server.kill();
    process.exitCode = code;
    setImmediate(() => process.exit(process.exitCode || 0));
  };

  process.once('SIGINT', () => shutdown(130));
  process.once('SIGTERM', () => shutdown(143));
  server.once('error', (error) => {
    console.error(`Failed to start dashboard server: ${error.message}`);
    shutdown(1);
  });

  await waitForServer();

  try {
    const result = await runApiSmokeTests(filePath, { baseUrl: BASE_URL });
    shutdown(result.exitCode);
  } catch (error) {
    console.error(error.message || error);
    shutdown(1);
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});

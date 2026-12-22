#!/usr/bin/env node

/* === CLI Entry Point === */

const { analyzeResolvedLogFile } = require('./services/logAnalysisService');
const { downloadLogs, createCloudManagerTailSession } = require('./services/cloudManagerService');
const { validateFilePath } = require('./utils/files');

function parseArgs(argv) {
  const [firstArg, secondArg, ...rest] = argv;

  // `cloudmanager` is a subcommand too, with its own actions. A missing or
  // mistyped action used to fall through to the local branch, so the word
  // "cloudmanager" became the path and the CLI answered with the extension
  // rule ("Invalid file type ...") instead of naming the bad action.
  if (firstArg === 'cloudmanager') {
    if (secondArg === 'analyze' || secondArg === 'tail') {
      return {
        mode: 'cloudmanager',
        action: secondArg,
        flags: parseFlags(rest)
      };
    }

    // `cloudmanager` is a subcommand too, with its own actions. A missing or
    // mistyped action used to fall through to the local branch, so the word
    // "cloudmanager" became the path and the CLI answered with the extension
    // rule ("Invalid file type ...") instead of naming the bad action.
    return {
      mode: 'usage',
      error: secondArg
        ? `Unknown cloudmanager action: "${secondArg}". Expected "analyze" or "tail".`
        : null
    };
  }

  if (firstArg === 'dashboard') {
    return { mode: 'dashboard' };
  }

  // `analyze` is a subcommand, so its argument is the file. With no argument
  // the word itself used to become the path, and the CLI answered a missing
  // argument with "Invalid file type ..." instead of the usage text. An empty
  // path makes run() print usage, exactly like a bare invocation.
  if (firstArg === 'analyze') {
    return {
      mode: 'local',
      filePath: secondArg || ''
    };
  }

  return {
    mode: 'local',
    filePath: firstArg || ''
  };
}

function parseFlags(argv) {
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;

    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
      continue;
    }

    flags[key] = next;
    i++;
  }

  return flags;
}

function printUsage() {
  console.error('Usage:');
  console.error('  npx aem-log-analyzer <path-to-log-file>');
  console.error('  npx aem-log-analyzer analyze <path-to-log-file>');
  console.error('  npx aem-log-analyzer dashboard');
  console.error('  npx aem-log-analyzer cloudmanager analyze --programId <id> --environmentId <id> --service <name> --logName <name> --days <n> --outputDir <path>');
  console.error('  npx aem-log-analyzer cloudmanager tail --environmentId <id> --service <name> --logName <name> [--programId <id>]');
}

function ensureLocalFile(filePath) {
  if (!filePath) {
    throw new Error('A local file path is required.');
  }

  return validateFilePath(filePath);
}

function ensureCloudManagerAnalyzeFlags(flags = {}) {
  const required = ['programId', 'environmentId', 'service', 'logName', 'outputDir'];
  const missing = required.filter((key) => !flags[key]);

  if (missing.length) {
    throw new Error(`Missing required flags: ${missing.map((key) => `--${key}`).join(', ')}`);
  }
}

function ensureCloudManagerTailFlags(flags = {}) {
  const required = ['environmentId', 'service', 'logName'];
  const missing = required.filter((key) => !flags[key]);

  if (missing.length) {
    throw new Error(`Missing required flags: ${missing.map((key) => `--${key}`).join(', ')}`);
  }
}

function printAnalysisHeader(label) {
  console.log('\n=== AEM Log Analyzer ===\n');
  console.log(`Analyzing: ${label}\n`);
}

/* Latency is null when the log carries no timing column at all. Printing
   "null ms" (or a fabricated 0) would claim a measurement that never happened. */
function formatLatency(value) {
  return value === null || value === undefined ? 'n/a' : `${value} ms`;
}

function printAnalysisPayload(payload) {
  if (payload.warning) {
    console.log('--- Warning ---');
    console.log(payload.warning);
    if (payload.detection && payload.detection.consideredLines) {
      console.log(`Detection: ${payload.detection.matchedLines}/${payload.detection.consideredLines} sampled lines matched (${payload.detectedBy || 'content'}).`);
    }
    if (Array.isArray(payload.sampleLines) && payload.sampleLines.length) {
      console.log('Sample of what was read:');
      payload.sampleLines.forEach(line => console.log(`  ${line}`));
    }
    console.log('');
  }

  if (payload.mixedFile) {
    const byType = payload.summary.byType || {};
    const formats = Object.keys(byType).filter(type => byType[type].events > 0);
    console.log('--- Mixed File Summary ---');
    console.log(`Formats:          ${formats.join(', ')}`);
    console.log(`Events:           ${payload.summary.totalEvents}`);
    console.log(`Errors:           ${payload.summary.totalErrors}`);
    console.log(`Warnings:         ${payload.summary.totalWarnings}`);
    console.log(`Requests:         ${payload.summary.totalRequests}`);
    console.log('');
    console.log('--- Formats ---');
    formats.forEach(type => console.log(`${type}: ${byType[type].events} event(s)`));
    console.log('');
    return;
  }

  if (payload.logType === 'bundle') {
    console.log('--- Bundle Summary ---');
    console.log(`Archive:         ${payload.archive || ''}`);
    console.log(`Files:           ${payload.summary.analyzedFiles} analysed, ${payload.summary.failedFiles} failed`);
    console.log(`Errors:          ${payload.summary.totalErrors}`);
    console.log(`Warnings:        ${payload.summary.totalWarnings}`);
    console.log(`Requests:        ${payload.summary.totalRequests}`);
    console.log('');

    console.log('--- Files ---');
    (payload.files || []).forEach((file, index) => {
      const status = file.supported ? `${file.logType} (${file.rows} rows)` : `skipped: ${file.warning || 'unsupported'}`;
      console.log(`${index + 1}. ${file.fileName} — ${status}`);
    });
    console.log('');

    const byType = payload.summary.byType || {};
    const types = Object.keys(byType).filter(type => byType[type].files > 0);
    if (types.length) {
      console.log('--- Detected Types ---');
      types.forEach(type => {
        console.log(`${type}: ${byType[type].files} file(s), ${byType[type].rows} row(s)`);
      });
      console.log('');
    }

    (payload.warnings || []).forEach(warning => console.log(`Warning: ${warning}`));
    if ((payload.warnings || []).length) console.log('');
    return;
  }

  if (payload.logType === 'access') {
    console.log('--- Summary ---');
    console.log(`Total Requests:    ${payload.summary.totalRequests}`);
    console.log(`Avg Response Time: ${formatLatency(payload.summary.avgResponseTime)}`);
    console.log(`P95 Response Time: ${formatLatency(payload.summary.p95ResponseTime)}`);
    console.log(`Slow Requests:     ${payload.summary.slowRequests}`);

    const statuses = Object.entries(payload.statuses || {})
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 10);
    if (statuses.length) {
      console.log('\n--- Top Status Codes ---');
      statuses.forEach(([status, count], index) => {
        console.log(`${index + 1}. [${count}x] ${status}`);
      });
    }

    console.log('\n--- Top Requested URLs ---');
    (payload.results || []).slice(0, 10).forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${entry.url}`);
    });
    console.log('');
    return;
  }

  if (payload.logType === 'request') {
    console.log('--- Summary ---');
    console.log(`Total Requests:    ${payload.summary.totalRequests}`);
    console.log(`Avg Response Time: ${formatLatency(payload.summary.avgResponseTime)}`);
    console.log(`Slow Requests:     ${payload.summary.slowRequests}`);
    console.log(`P95 Response Time: ${formatLatency(payload.summary.p95ResponseTime)}`);
    console.log('\n--- Top Request URLs ---');
    payload.results.slice(0, 10).forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${entry.url}`);
    });
    console.log('');
    return;
  }

  if (payload.logType === 'cdn') {
    console.log('--- Summary ---');
    console.log(`Total Requests: ${payload.summary.totalRequests}`);
    console.log(`Avg TTFB:       ${formatLatency(payload.summary.ttfbSamples ? payload.summary.avgTtfb : null)}`);
    console.log(`Avg TTLB:       ${formatLatency(payload.summary.ttlbSamples ? payload.summary.avgTtlb : null)}`);
    console.log(`Cache Hit Ratio:${payload.summary.cacheHitRatio}%`);
    console.log('\n--- Top Status Codes ---');
    Object.entries(payload.statuses || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .forEach(([status, count], index) => {
        console.log(`${index + 1}. [${count}x] ${status}`);
      });
    console.log('');
    return;
  }

  if (payload.logType === 'dispatcher') {
    console.log('--- Summary ---');
    console.log(`Total Events:    ${payload.summary.totalEvents}`);
    console.log(`Total Requests:  ${payload.summary.totalRequests}`);
    console.log(`Total Errors:    ${payload.summary.totalErrors}`);
    console.log(`Total Warnings:  ${payload.summary.totalWarnings}`);
    console.log('\n--- Filter Rules ---');
    const allowed = payload.filterRules ? payload.filterRules.allowed : payload.summary.allowedRequests;
    const blocked = payload.filterRules ? payload.filterRules.blocked : payload.summary.blockedRequests;
    console.log(`Allowed:         ${allowed}`);
    console.log(`Blocked:         ${blocked}`);
    console.log('\n--- Cache Performance ---');
    console.log(`Hits:            ${payload.summary.cacheHits}`);
    console.log(`Misses:          ${payload.summary.cacheMisses}`);
    console.log(`Hit Ratio:       ${payload.summary.cacheHitRatio}%`);
    console.log('\n--- Top Requested URLs ---');
    (payload.topUrls || []).slice(0, 10).forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${entry.url}`);
    });
    console.log('\n--- Slowest Requests ---');
    (payload.slowestRequests || []).slice(0, 10).forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.responseTime}ms] ${entry.url || entry.rawLine}`);
    });
    console.log('');
    return;
  }

  if (payload.logType === 'httpderror') {
    console.log('--- Summary ---');
    console.log(`Total Entries:   ${payload.summary.totalEntries}`);
    console.log(`Total Errors:    ${payload.summary.totalErrors}`);
    console.log(`Total Warnings:  ${payload.summary.totalWarnings}`);
    console.log(`Total Notices:   ${payload.summary.totalNotices}`);
    console.log('\n--- Top Error Codes ---');
    (payload.errorCodes || []).slice(0, 10).forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${entry.code}`);
    });
    console.log('\n--- Top Modules ---');
    (payload.modules || []).slice(0, 10).forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${entry.module}`);
    });
    console.log('\n--- Top Recurring Messages ---');
    // `groupedMessages` is level-agnostic (each group carries its `level`), so
    // this section also lists warnings and notices. The heading used to say
    // "Errors", which claimed a level the rows below it did not all have.
    (payload.groupedMessages || []).slice(0, 10).forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${String(entry.message || '').substring(0, 120)}`);
    });
    console.log('');
    return;
  }

  console.log('--- Summary ---');
  console.log(`Total Errors:    ${payload.summary.totalErrors}`);
  console.log(`Total Warnings:  ${payload.summary.totalWarnings}`);
  console.log(`Unique Errors:   ${payload.summary.uniqueErrors}`);
  console.log(`Unique Warnings: ${payload.summary.uniqueWarnings}`);

  console.log('\n--- Top 10 Repeated Errors ---');
  payload.results
    .filter((entry) => entry.level === 'ERROR')
    .slice(0, 10)
    .forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${String(entry.message || '').substring(0, 120)}`);
    });

  console.log('\n--- Top 10 Repeated Warnings ---');
  payload.results
    .filter((entry) => entry.level === 'WARN')
    .slice(0, 10)
    .forEach((entry, index) => {
      console.log(`${index + 1}. [${entry.count}x] ${String(entry.message || '').substring(0, 120)}`);
    });

  console.log('');
}

function formatTailEntry(entry = {}) {
  if (entry.rawLine) return entry.rawLine;
  if (entry.message) return entry.message;
  return JSON.stringify(entry);
}

/* A bundle whose every member failed is a failed analysis. The payload already
   says so (success: false); the CLI printed "0 analysed, N failed" and exited
   0, so a scripted run could not tell it apart from a good one. A single
   unsupported file already exits 1, so the archive form must too. */
function failOnUnanalyzedPayload(payload) {
  if (!payload || payload.logType !== 'bundle') return;
  if (payload.success === false) {
    process.exitCode = 1;
  }
}

async function runLocalAnalysis(filePath) {
  const targetPath = ensureLocalFile(filePath);
  printAnalysisHeader(targetPath);
  const { payload } = await analyzeResolvedLogFile(targetPath);
  printAnalysisPayload(payload);
  failOnUnanalyzedPayload(payload);
}

async function runCloudManagerAnalysis(flags) {
  ensureCloudManagerAnalyzeFlags(flags);

  const download = await downloadLogs({
    programId: flags.programId,
    environmentId: flags.environmentId,
    service: flags.service,
    logName: flags.logName,
    days: flags.days || 1,
    outputDirectory: flags.outputDir
  });

  console.log('\n--- Downloaded Files ---');
  download.downloadedFiles.forEach((filePath, index) => {
    console.log(`${index + 1}. ${filePath}`);
  });
  console.log(`\nSelected for analysis: ${download.analyzedFile}`);

  printAnalysisHeader(download.analyzedFile);
  const { payload } = await analyzeResolvedLogFile(download.analyzedFile);
  printAnalysisPayload(payload);
  failOnUnanalyzedPayload(payload);
}

async function runCloudManagerTail(flags) {
  ensureCloudManagerTailFlags(flags);

  let failed = false;

  await new Promise((resolve) => {
    const handleSigint = () => {
      session.stop();
    };

    const session = createCloudManagerTailSession({
      programId: flags.programId,
      environmentId: flags.environmentId,
      service: flags.service,
      logName: flags.logName,
      imsContextName: flags.imsContextName
    }, {
      onStatus: ({ status, message, commandPreview }) => {
        if (status === 'starting') {
          console.error(`Starting live tail: ${commandPreview}`);
        }
        if (message) {
          console.error(message);
        }
      },
      onEntry: (entry) => {
        process.stdout.write(`${formatTailEntry(entry)}\n`);
      },
      onError: (error) => {
        failed = true;
        process.stderr.write(`Error: ${error.message}\n`);
      },
      onStopped: () => {
        process.removeListener('SIGINT', handleSigint);
        resolve();
      }
    });

    process.once('SIGINT', handleSigint);
    session.start();
  });

  /* A dead tail must not exit 0. `onStopped` fires for success and failure
     alike, so every way a tail can die (aio missing, aio exiting non-zero,
     auth or environment errors) printed "Error: …" and still returned 0 —
     a wrapper or a CI job could not tell a failed tail from a healthy one. */
  if (failed) process.exitCode = 1;
}

async function run() {
  const options = parseArgs(process.argv.slice(2));

  try {
    if (options.mode === 'usage') {
      if (options.error) {
        console.error(`Error: ${options.error}`);
      }
      printUsage();
      process.exit(1);
    }

    if (options.mode === 'dashboard') {
      const { startServer } = require('./server');
      startServer();
      return;
    }

    if (options.mode === 'cloudmanager') {
      if (options.action === 'tail') {
        await runCloudManagerTail(options.flags);
        return;
      }

      await runCloudManagerAnalysis(options.flags);
      return;
    }

    if (!options.filePath) {
      printUsage();
      process.exit(1);
    }

    await runLocalAnalysis(options.filePath);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  // Report a rejected run instead of letting Node print an unhandled rejection
  // (Sonar S9383), and keep the exit code meaningful for scripts.
  run().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  parseFlags,
  printAnalysisPayload,
  run
};

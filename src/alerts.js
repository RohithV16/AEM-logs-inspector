/* === Alert Configuration === */

// Default thresholds for AEM error monitoring
// These values are tuned for typical AEM production environments
const DEFAULT_THRESHOLDS = {
  maxErrors: 50,
  maxWarnings: 500,
  maxUniqueErrors: 20,
  // Critical AEM components that indicate serious issues when logging errors
  criticalLoggers: ['com.adobe.granite.replication', 'org.apache.sling.engine.impl.SlingMainServlet']
};

/* === Alert Checking === */

/**
 * Checks log analysis results against thresholds to generate alerts.
 * @param {Object} summary - Aggregated log statistics
 * @param {Array} results - Array of log analysis results with details
 * @param {Object} thresholds - Custom threshold values (optional, partial overrides)
 * @returns {Array} Array of alert objects with level and message
 */
function checkAlerts(summary = {}, results = [], thresholds = {}) {
  /* A caller may override one threshold (`POST /api/alerts/check` with
     `{"thresholds":{"maxErrors":10}}`) and expect the rest to keep their
     defaults. Reading the raw object instead threw
     `thresholds.criticalLoggers is not iterable` for any partial override, so
     the route answered `success:false` and dropped *every* alert — including
     the maxErrors one the caller had just configured. Merging over the defaults
     keeps an unspecified key at its documented value; an explicit empty
     `criticalLoggers` still disables the logger check. */
  const limits = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };
  const criticalLoggers = Array.isArray(limits.criticalLoggers)
    ? limits.criticalLoggers
    : DEFAULT_THRESHOLDS.criticalLoggers;
  const alerts = [];

  // High error count indicates acute issues requiring immediate attention
  if (summary.totalErrors > limits.maxErrors) {
    alerts.push({ level: 'error', message: `High error count: ${summary.totalErrors} (threshold: ${limits.maxErrors})` });
  }

  // Warnings above threshold may indicate degrading system health
  if (summary.totalWarnings > limits.maxWarnings) {
    alerts.push({ level: 'warning', message: `High warning count: ${summary.totalWarnings} (threshold: ${limits.maxWarnings})` });
  }

  // Many unique errors suggest systemic issues rather than isolated incidents
  if (summary.uniqueErrors > limits.maxUniqueErrors) {
    alerts.push({ level: 'warning', message: `Many unique errors: ${summary.uniqueErrors} (threshold: ${limits.maxUniqueErrors})` });
  }

  // Check for errors from critical AEM components
  // Replication failures and Sling engine errors directly impact content delivery
  for (const logger of criticalLoggers) {
    const match = results.find(r => r.examples && r.examples.some(ex => ex.logger && ex.logger.includes(logger)));
    if (match) {
      alerts.push({ level: 'error', message: `Critical logger error: ${logger} (${match.count}x)` });
    }
  }

  return alerts;
}

module.exports = { checkAlerts, DEFAULT_THRESHOLDS };

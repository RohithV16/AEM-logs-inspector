/* === Supported Log Types Registry ===
 *
 * Single source of truth for every log family this tool understands: the Cloud
 * Manager names, the aliases seen in the wild, the family id, the UI filter
 * panel, and the ordering used by filename detection.
 *
 * Pure data on purpose — no requires — so parser.js, the services, the routes
 * and the frontend helpers can all import it without creating a require cycle.
 *
 * Alias order matters. The list is scanned top-down and the first alias that is
 * a substring of the lowercased path wins, so the specific names have to come
 * before the generic ones:
 *   - 'httpderror' / 'httperror' before 'error'   (both contain "error")
 *   - 'aemaccess'   / 'httpdaccess' before nothing else contains "access"
 *   - 'aemdispatcher' before 'dispatcher'
 *
 * Apache's own defaults ('error.log', 'access.log') are matched explicitly by
 * their full file name, never by a bare 'error'/'access' substring: a path like
 * /content/accessibility/error-report.log must not be forced into a parser by
 * the directory it happens to sit in.
 */

const LOG_TYPE_DEFINITIONS = [
  {
    logType: 'httpderror',
    logFamily: 'httpd-error',
    label: 'Apache HTTPD Error Logs',
    shortLabel: 'HTTPD Error',
    order: 4,
    panelId: 'httpdErrorFilters',
    workerService: 'httpderror',
    aliases: [
      'httpderror',
      'httpd_error',
      'httpd-error',
      'httperror',
      'aemhttpderror',
      'httpd_error.log',
      'error_log'
    ]
  },
  {
    logType: 'access',
    logFamily: 'apache-access',
    label: 'Access Logs',
    shortLabel: 'Access',
    order: 5,
    panelId: 'accessFilters',
    workerService: 'access',
    aliases: [
      'aemaccess',
      'httpdaccess',
      'httpd_access',
      'httpd-access',
      'aemhttpdaccess',
      'access.log',
      'access_log',
      'access.log.gz'
    ]
  },
  {
    logType: 'dispatcher',
    logFamily: 'aem-dispatcher',
    label: 'Dispatcher Logs',
    shortLabel: 'Dispatcher',
    order: 3,
    panelId: 'dispatcherFilters',
    workerService: 'dispatcher',
    aliases: ['aemdispatcher', 'aem_dispatcher', 'dispatcher']
  },
  {
    logType: 'error',
    logFamily: 'aem-error',
    label: 'AEM Error Logs',
    shortLabel: 'Error',
    order: 0,
    panelId: 'errorFilters',
    workerService: 'error',
    aliases: ['aemerror', 'aem_error', 'aemerror.log', 'error.log', 'error']
  },
  {
    logType: 'request',
    logFamily: 'aem-request',
    label: 'Request Logs',
    shortLabel: 'Request',
    order: 1,
    panelId: 'requestFilters',
    workerService: 'request',
    aliases: ['aemrequest', 'aem_request', 'aemrequest.log', 'request.log', 'request']
  },
  {
    logType: 'cdn',
    logFamily: 'cdn-json',
    label: 'CDN Logs',
    shortLabel: 'CDN',
    order: 2,
    panelId: 'cdnFilters',
    workerService: 'cdn',
    aliases: ['cdn']
  }
];

const LOG_TYPE_BY_ID = LOG_TYPE_DEFINITIONS.reduce((acc, definition) => {
  acc[definition.logType] = definition;
  return acc;
}, {});

/**
 * Resolves a log type from a file path, using the alias table above.
 * @param {string} filePath - Path or bare file name
 * @returns {string|null} logType id, or null when no alias matches
 */
function resolveLogTypeFromFileName(filePath) {
  const fileName = String(filePath || '').toLowerCase();
  if (!fileName) return null;

  for (const definition of LOG_TYPE_DEFINITIONS) {
    for (const alias of definition.aliases) {
      if (fileName.includes(alias)) {
        return definition.logType;
      }
    }
  }

  return null;
}

/**
 * Returns the registry entry for a log type.
 * @param {string} logType
 * @returns {Object|null}
 */
function getLogTypeDefinition(logType) {
  return LOG_TYPE_BY_ID[logType] || null;
}

/**
 * Default log family for a type (content detection may refine it, e.g. aem-access).
 * @param {string} logType
 * @returns {string}
 */
function getLogFamily(logType) {
  const definition = getLogTypeDefinition(logType);
  return definition ? definition.logFamily : 'unknown';
}

/**
 * Filter panel element id the dashboard should show for a log type. Keeping this
 * next to the type stops the frontend from silently falling back to the error
 * panel for a type it does not recognise (the old access-log bug).
 * @param {string} logType
 * @returns {string}
 */
function getFilterPanelId(logType) {
  const definition = getLogTypeDefinition(logType);
  return definition ? definition.panelId : 'errorFilters';
}

/** @returns {string[]} every supported log type id */
function listLogTypes() {
  return LOG_TYPE_DEFINITIONS.map(definition => definition.logType);
}

/** @returns {string[]} every alias, for documentation and tests */
function listAliases() {
  return LOG_TYPE_DEFINITIONS.reduce((acc, definition) => acc.concat(definition.aliases), []);
}

/** Cloud Manager (service, log name) pairs, per Adobe's list-available-log-options. */
const CLOUD_MANAGER_LOG_OPTIONS = [
  { service: 'author', name: 'aemerror' },
  { service: 'author', name: 'aemrequest' },
  { service: 'author', name: 'aemaccess' },
  { service: 'author', name: 'cdn' },
  { service: 'publish', name: 'aemerror' },
  { service: 'publish', name: 'aemrequest' },
  { service: 'publish', name: 'aemaccess' },
  { service: 'publish', name: 'cdn' },
  { service: 'preview_publish', name: 'aemerror' },
  { service: 'preview_publish', name: 'aemrequest' },
  { service: 'preview_publish', name: 'aemaccess' },
  { service: 'preview_publish', name: 'cdn' },
  { service: 'dispatcher', name: 'aemdispatcher' },
  { service: 'dispatcher', name: 'httpderror' },
  { service: 'dispatcher', name: 'httpdaccess' },
  { service: 'preview_dispatcher', name: 'aemdispatcher' },
  { service: 'preview_dispatcher', name: 'httpderror' },
  { service: 'preview_dispatcher', name: 'httpdaccess' }
];

module.exports = {
  LOG_TYPE_DEFINITIONS,
  CLOUD_MANAGER_LOG_OPTIONS,
  resolveLogTypeFromFileName,
  getLogTypeDefinition,
  getLogFamily,
  getFilterPanelId,
  listLogTypes,
  listAliases
};

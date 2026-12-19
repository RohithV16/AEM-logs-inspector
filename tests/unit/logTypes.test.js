const path = require('path');
const {
  LOG_TYPE_DEFINITIONS,
  CLOUD_MANAGER_LOG_OPTIONS,
  resolveLogTypeFromFileName,
  getLogTypeDefinition,
  getLogFamily,
  getFilterPanelId,
  listLogTypes
} = require('../../src/logTypes');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

describe('logTypes registry', () => {
  test('every Cloud Manager log name resolves to a supported type', () => {
    const expected = {
      aemerror: 'error',
      aemrequest: 'request',
      aemaccess: 'access',
      aemdispatcher: 'dispatcher',
      httpderror: 'httpderror',
      httperror: 'httpderror',
      httpdaccess: 'access',
      cdn: 'cdn'
    };

    Object.entries(expected).forEach(([name, type]) => {
      expect(resolveLogTypeFromFileName(`author_${name}_2026-03-29.log`)).toBe(type);
    });
  });

  test('Cloud Manager option list covers every documented service/log pair', () => {
    const pairs = CLOUD_MANAGER_LOG_OPTIONS.map(option => `${option.service}/${option.name}`);
    [
      'author/aemerror',
      'author/aemrequest',
      'author/aemaccess',
      'author/cdn',
      'publish/aemerror',
      'publish/aemaccess',
      'publish/cdn',
      'preview_publish/aemerror',
      'preview_publish/aemaccess',
      'dispatcher/aemdispatcher',
      'dispatcher/httpderror',
      'dispatcher/httpdaccess',
      'preview_dispatcher/aemdispatcher',
      'preview_dispatcher/httpderror',
      'preview_dispatcher/httpdaccess'
    ].forEach(pair => expect(pairs).toContain(pair));
  });

  test('cloud manager option names all map to a known log type', () => {
    CLOUD_MANAGER_LOG_OPTIONS.forEach(option => {
      expect(getLogTypeDefinition(resolveLogTypeFromFileName(option.name))).not.toBeNull();
    });
  });

  test('generic Apache names resolve to the Apache families, not AEM families', () => {
    // error.log used to be parsed as an AEM Java error log purely because the
    // name contains "error".
    expect(resolveLogTypeFromFileName('/var/log/apache/error.log')).toBe('error');
    expect(resolveLogTypeFromFileName('/var/log/apache/error_log')).toBe('httpderror');
    expect(resolveLogTypeFromFileName('/var/log/apache/access.log')).toBe('access');
  });

  test('every definition has the fields the pipeline derives from it', () => {
    LOG_TYPE_DEFINITIONS.forEach(definition => {
      expect(definition.logType).toBeTruthy();
      expect(definition.logFamily).toBeTruthy();
      expect(definition.panelId).toBeTruthy();
      expect(Array.isArray(definition.aliases)).toBe(true);
      expect(definition.aliases.length).toBeGreaterThan(0);
      expect(getLogFamily(definition.logType)).toBe(definition.logFamily);
      expect(getFilterPanelId(definition.logType)).toBe(definition.panelId);
    });
  });

  test('unknown names and unknown types fall back safely', () => {
    expect(resolveLogTypeFromFileName('/tmp/random-notes.txt')).toBeNull();
    expect(resolveLogTypeFromFileName('')).toBeNull();
    expect(getFilterPanelId('nope')).toBe('errorFilters');
    expect(getLogFamily('nope')).toBe('unknown');
    expect(listLogTypes().sort()).toEqual(['access', 'cdn', 'dispatcher', 'error', 'httpderror', 'request']);
  });

  test('fixture file names resolve to the intended type', () => {
    expect(resolveLogTypeFromFileName(path.join(FIXTURES, 'dispatcher_aemdispatcher.log'))).toBe('dispatcher');
    expect(resolveLogTypeFromFileName(path.join(FIXTURES, 'dispatcher_httperror_2026-03-29.log'))).toBe('httpderror');
  });
});

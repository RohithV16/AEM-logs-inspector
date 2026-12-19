const fs = require('fs');
const path = require('path');

describe('Dispatcher & HTTPD Error Frontend UI (Task 6)', () => {
  const htmlPath = path.join(__dirname, '../../public/index.html');
  const jsPath = path.join(__dirname, '../../public/app.js');

  test('public/index.html defines dispatcher and httpd error filter panels', () => {
    const html = fs.readFileSync(htmlPath, 'utf8');

    // Dispatcher filter panel
    expect(html).toContain('id="dispatcherFilters"');
    expect(html).toContain('id="dispatcherActionFilter"');
    expect(html).toContain('id="dispatcherFarmFilter"');
    expect(html).toContain('id="dispatcherCacheFilter"');
    expect(html).toContain('<option value="ALLOW">ALLOW</option>');
    expect(html).toContain('<option value="BLOCK">BLOCK</option>');

    // HTTPD error filter panel
    expect(html).toContain('id="httpdErrorFilters"');
    expect(html).toContain('id="httpdModuleFilter"');
    expect(html).toContain('id="httpdErrorCodeFilter"');
  });

  test('public/app.js registers log type icons and labels', () => {
    const js = fs.readFileSync(jsPath, 'utf8');

    expect(js).toMatch(/dispatcher:\s*['"]🛡️['"]/);
    expect(js).toMatch(/httpderror:\s*['"]🌐['"]/);
    expect(js).toMatch(/access:\s*['"]📡['"]/);

    expect(js).toMatch(/dispatcher:\s*['"]Dispatcher Logs['"]/);
    expect(js).toMatch(/httpderror:\s*['"]HTTPD Error Logs['"]/);
    expect(js).toMatch(/access:\s*['"]Access Logs['"]/);
  });

  test('public/app.js handles filter panel switching and option population', () => {
    const js = fs.readFileSync(jsPath, 'utf8');

    expect(js).toContain('dispatcherFilters');
    expect(js).toContain('httpdErrorFilters');
    expect(js).toContain('populateSelect(\'dispatcherActionFilter\'');
    expect(js).toContain('populateSelect(\'dispatcherFarmFilter\'');
    expect(js).toContain('populateSelect(\'dispatcherCacheFilter\'');
    expect(js).toContain('populateSelect(\'httpdModuleFilter\'');
    expect(js).toContain('populateSelect(\'httpdErrorCodeFilter\'');
  });

  test('public/app.js gathers dispatcher and httpderror filter payloads', () => {
    const js = fs.readFileSync(jsPath, 'utf8');

    expect(js).toContain('function getCurrentDispatcherFilterPayload()');
    expect(js).toContain('function getCurrentHttpdErrorFilterPayload()');
    expect(js).toContain('getCurrentFilterPayload');
    expect(js).toContain('filterAction');
    expect(js).toContain('dispatcherFarmFilter');
    expect(js).toContain('httpdModuleFilter');
    expect(js).toContain('httpdErrorCodeFilter');
  });

  test('public/app.js defines event rendering functions', () => {
    const js = fs.readFileSync(jsPath, 'utf8');

    expect(js).toContain('function renderDispatcherEvent(evt, i)');
    expect(js).toContain('function renderHttpdErrorEvent(evt, i)');
    expect(js).toContain('renderRequestEvent(evt, i)');
    expect(js).toContain('data-tab="raw"');
  });
});

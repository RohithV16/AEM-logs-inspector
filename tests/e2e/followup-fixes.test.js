const { test, expect } = require('@playwright/test');
const path = require('path');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

test.describe('PR follow-up dashboard fixes', () => {
  test('ZIP bundle shows the per-member summary without raw-events errors', async ({ page }) => {
    await page.goto('/');
    await page.locator('#filePath').fill(path.join(FIXTURES, 'cloudmanager-bundle.zip'));
    await page.locator('#analyzeBtn').click();

    await expect(page.locator('#rawEvents')).toContainText('Archive bundle', { timeout: 15000 });
    await expect(page.locator('#rawEvents')).toContainText('6 of 6 files analysed');
    await expect(page.locator('#rawEvents')).toContainText('author_aemerror.log');
    await expect(page.locator('#workspaceModeBadge')).toHaveText('Bundle');
    await expect(page.locator('.toast.error')).toHaveCount(0);
  });

  test('single mixed-format file opens the mixed workspace with all events and a warning toast', async ({ page }) => {
    await page.goto('/');
    await page.locator('#filePath').fill(path.join(FIXTURES, 'mixed_formats.log'));
    await page.locator('#analyzeBtn').click();

    await expect(page.locator('#rawEvents')).toContainText('Showing 1-6 of 6 events', { timeout: 15000 });
    await expect(page.locator('#workspaceTitle')).toHaveText('Mixed-format log analysis');
    await expect(page.locator('#mixedFilters')).toBeVisible();
    await expect(page.locator('.toast.warning').first()).toContainText('several formats');
    await expect(page.locator('.toast.error')).toHaveCount(0);
  });
});

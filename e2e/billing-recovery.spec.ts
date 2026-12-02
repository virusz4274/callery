import { expect, test } from '@playwright/test';
import { mockAdmin } from './fixtures/admin';

test.use({ serviceWorkers: 'block' });
test.setTimeout(120_000);

for (const width of [390, 1280]) {
    test(`Lifetime payment recovery preserves ownership at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockAdmin(page, '/admin/billing-fixture?lifetime');
        await expect(page.getByText('Your lifetime access is permanent.', { exact: false })).toBeVisible();
        await expect(page.getByText('Review your billing', { exact: true })).toBeVisible();
        await expect(page.getByText(/The last payment could not be completed/)).toBeVisible();
        await expect(page.getByRole('switch', { name: 'Allow Lifetime usage billing' })).toBeVisible();
        await expect(page.getByText('Payment to resolve before tax', { exact: true })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`lifetime-recovery-${width}.png`), fullPage: true });
        await page.getByRole('button', { name: 'Open payment portal', exact: true }).click();
        await expect(page).toHaveURL(/usage=ready/);
        await expect(page.getByText('Review your billing', { exact: true })).toHaveCount(0);
        const usage = page.getByRole('region', { name: 'Usage charges' });
        await expect(usage.getByText('$2.40', { exact: true })).toBeVisible();
        expect(fixture.calls.filter(call => call.name === 'openBillingPortal')).toHaveLength(1);
        expect(fixture.unexpected).toEqual([]);
    });
}

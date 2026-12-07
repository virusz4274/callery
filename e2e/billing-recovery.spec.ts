import { expect, test } from '@playwright/test';
import { mockAdmin } from './fixtures/admin';
import { archivePack, packRenewal, storagePackBilling } from './fixtures/storage-packs';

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

    test(`storage pack changes keep quota pending until renewal at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockAdmin(page, '/admin/storage-packs-fixture');
        let scheduled: { id: string; effectiveAt: string; tier: typeof archivePack } | undefined;
        const changes: unknown[] = [];
        await page.route('**/api/billing/status', route => route.fulfill({
            json: { ...storagePackBilling, storageAddons: { ...storagePackBilling.storageAddons, scheduled } },
        }));
        await page.route('**/api/billing/storage-addon', route => {
            const change = route.request().postDataJSON();
            changes.push(change);
            if (change.expectedRenewalAt !== packRenewal || change.expectedChangeId !== (scheduled?.id ?? null)) {
                return route.fulfill({ status: 409, json: { error: 'Refresh your billing details.' } });
            }
            scheduled = change.version === archivePack.version ? { id: 'scheduled-archive', effectiveAt: packRenewal, tier: archivePack } : undefined;
            return route.fulfill({ json: { success: true } });
        });

        const packs = page.getByRole('region', { name: 'Storage packs' });
        await expect(packs.getByRole('button', { name: 'Schedule pack' })).toBeDisabled();
        await packs.getByRole('radio', { name: /Archive · 10 GiB extra/ }).check();
        await packs.getByRole('button', { name: 'Schedule pack' }).click();
        await expect(packs.getByRole('status')).toContainText('Archive is scheduled for renewal');
        await expect(packs.getByText('2 GiB total storage, including 2 GiB from your plan.')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`storage-packs-${width}.png`), fullPage: true });
        await packs.getByRole('button', { name: 'Undo scheduled change' }).click();
        await expect(packs.getByRole('button', { name: 'Undo scheduled change' })).toHaveCount(0);
        expect(changes).toEqual([
            { version: archivePack.version, expectedRenewalAt: packRenewal, expectedChangeId: null },
            { version: null, expectedRenewalAt: packRenewal, expectedChangeId: 'scheduled-archive' },
        ]);
        expect(fixture.unexpected).toEqual([]);
    });
}

import { expect, test } from '@playwright/test';
import { mockAdmin } from './fixtures/admin';
import { archivePack, packRenewal, storagePackBilling } from './fixtures/storage-packs';
import { MANAGED_LAUNCH_OFFERS } from '../shared/managed-launch-pricing';
import type { PublicPlan } from '../src/lib/billing/public-types';

test.use({ serviceWorkers: 'block' });
test.setTimeout(120_000);

const trialBilling = '/admin/billing-plan-picker-fixture?tab=billing';
const currentOperation = '4ab22719-9442-4e52-ac39-39301782d727';
const oldOperation = 'a710a345-73db-412e-aaaf-694ac2f319bf';

test('a checkout without a redirect starts tracking the operation without a reload', async ({ page }) => {
    const fixture = await mockAdmin(page, trialBilling, name => {
        if (name === 'getUpgradeablePlans') return [{
            id: 'standard', key: 'standard', name: 'Standard', description: '', currency: 'USD',
            price: 10, interval: 'monthly', features: [], isPurchasable: true, catalogVersion: 'fixture',
        } satisfies PublicPlan];
    });
    await page.evaluate(() => history.replaceState({ __NA: true, callerySettingsSection: true }, ''));
    const purchase = { operationId: currentOperation, status: 'checkout_ready' };
    let observed = false;
    await page.route('**/api/billing/checkout', route => route.fulfill({
        status: 202, json: { operationId: currentOperation, status: 'awaiting_provider' },
    }));
    await page.route('**/api/billing/status', route => route.fulfill({
        json: { collection: 'ready', purchase: observed ? purchase : undefined },
    }));
    await page.route(`**/api/billing/purchases/${currentOperation}`, route => {
        observed = true;
        return route.fulfill({ json: { ...purchase, url: 'https://checkout.example.test/standard' } });
    });
    await page.getByRole('button', { name: 'Choose a plan', exact: true }).click();
    await page.getByRole('button', { name: 'Choose Standard', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Continue checkout' })).toBeVisible();
    expect(new URL(page.url()).searchParams.get('paymentOperation')).toBe(currentOperation);
    // Next ignores native history updates that replay its own __NA marker.
    expect(await page.evaluate(() => history.state)).toEqual({ callerySettingsSection: true });
    await expect(page.getByRole('button', { name: 'Choose a plan', exact: true })).toHaveCount(0);
    expect(fixture.unexpected).toEqual([]);
});

test('active checkout supersedes an old callback and exhausted checks can be retried', async ({ page }) => {
    await page.clock.install();
    const fixture = await mockAdmin(page, trialBilling);
    let available = false;
    let checks = 0;
    await page.route('**/api/billing/status', route => route.fulfill({
        json: { collection: 'ready', purchase: available ? undefined : { operationId: currentOperation, status: 'pending' } },
    }));
    await page.route(`**/api/billing/purchases/${currentOperation}`, route => {
        checks++;
        return available ? route.fulfill({ json: { operationId: currentOperation, status: 'paid' } })
            : route.fulfill({ status: 503, json: { error: 'Temporary outage' } });
    });
    await page.goto(`${trialBilling}&paymentOperation=${oldOperation}`);
    await expect(page.getByText('Checking payment status…')).toBeVisible();
    await expect.poll(async () => {
        await page.clock.fastForward(2100);
        return checks;
    }, { intervals: [50], timeout: 15_000 }).toBe(30);
    await expect(page.getByText('Checking payment status…')).toHaveCount(0);
    await expect(page.getByText(/Automatic payment checks have stopped/)).toBeVisible();
    available = true;
    await page.getByRole('button', { name: 'Refresh billing' }).click();
    await expect(page.getByText('Payment confirmed.')).toBeVisible();
    await expect(page.getByText(/Automatic payment checks have stopped/)).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('paymentOperation')).toBe(currentOperation);
    expect(fixture.unexpected).toEqual([]);
});

for (const width of [390, 1280]) {
    test(`plan picker shows all allowances and exact usage rates at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const plans = MANAGED_LAUNCH_OFFERS.map(({ tariff, ...plan }): PublicPlan => ({
            ...plan, id: plan.key, features: [...plan.features], catalogVersion: `fixture-${plan.key}`,
            overageBilling: 'postpaid', isPurchasable: true, usagePricing: {
                tier: plan.interval === 'lifetime' ? 'lifetime' : 'recurring', ready: true,
                currency: 'usd', minimumRecordingUsd: '0',
                transcriptionUsdPerWeightedMinute: String(tariff.weightedMinute), storageUsdPerGiB: String(tariff.storageGiB),
                providers: [{ id: 'gemini', name: 'Gemini', multiplier: 3, usdPerMinute: (3 * tariff.weightedMinute).toFixed(3) }],
            },
        }));
        const fixture = await mockAdmin(page, '/admin/billing-plan-picker-fixture', name => {
            if (name === 'getUpgradeablePlans') return plans;
        });
        await page.getByRole('button', { name: 'Choose a plan', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Choose a plan' });
        for (const line of [
            '10 GiB storage included', '300 weighted minutes per month', '$0.05 per weighted minute', '$0.10 per GiB per month',
            '30 GiB storage included', '600 weighted minutes per month', '$0.04 per weighted minute', '$0.075 per GiB per month',
            'All storage and transcription are billed by usage.', '$0.035 per weighted minute', '$0.05 per GiB per month',
        ]) await expect(dialog.getByText(line, { exact: true })).toBeVisible();
        await expect(dialog.getByText('once + usage', { exact: true })).toBeVisible();
        await expect(dialog.getByText(/Lifetime usage is collected at \$50.*\$8/)).toBeVisible();
        await dialog.locator('summary').filter({ hasText: 'Audio-minute rates by provider' }).nth(1).click();
        await expect(dialog.getByText('Gemini · $0.12 per audio minute (3× weight)', { exact: true })).toBeVisible();
        const founderCheckout = dialog.getByRole('button', { name: 'Choose Founder Lifetime Access' });
        expect(await founderCheckout.evaluate(button => {
            const range = document.createRange();
            range.selectNodeContents(button);
            const label = range.getBoundingClientRect();
            const bounds = button.getBoundingClientRect();
            return label.left >= bounds.left && label.right <= bounds.right;
        })).toBe(true);
        expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`plan-picker-${width}.png`) });
        expect(fixture.unexpected).toEqual([]);
    });

    test(`Lifetime payment recovery preserves ownership at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockAdmin(page, '/admin/billing-fixture?lifetime');
        await expect(page.getByText('Your lifetime access is permanent.', { exact: false })).toBeVisible();
        await expect(page.getByText('Review your billing', { exact: true })).toBeVisible();
        await expect(page.getByText(/The last payment could not be completed/)).toBeVisible();
        await expect(page.getByRole('switch', { name: 'Allow Lifetime usage billing' })).toBeVisible();
        await expect(page.getByText('Payment to resolve before tax', { exact: true })).toBeVisible();
        await expect(page.getByText('We charge $50 each time unpaid usage reaches that amount before tax.', { exact: false })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`lifetime-recovery-${width}.png`), fullPage: true });
        await page.getByRole('button', { name: 'Open payment portal', exact: true }).click();
        await expect(page).toHaveURL(/usage=ready/);
        await expect(page.getByText('Review your billing', { exact: true })).toHaveCount(0);
        const usage = page.getByRole('region', { name: 'Usage charges' });
        await expect(usage.getByText('$2.40', { exact: true })).toBeVisible();
        await expect(usage.getByText('At monthly billing, balances of $8.00 or more are due', { exact: false })).toBeVisible();
        await expect(usage.getByText('Next monthly billing check', { exact: true })).toBeVisible();
        await expect(usage.getByText(/Estimated payment on/)).toHaveCount(0);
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

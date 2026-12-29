import { expect, test } from '@playwright/test';
import { mockAdmin } from './fixtures/admin';
import { adminOfferDraft } from './fixtures/admin-data';
import { archivePack, packRenewal, storagePackBilling } from './fixtures/storage-packs';
import { MANAGED_LAUNCH_OFFERS, MANAGED_LAUNCH_WEIGHTS, MANAGED_STORAGE_PACKS } from '../shared/managed-launch-pricing';
import type { PublicPlan } from '../src/lib/billing/public-types';

test.use({ serviceWorkers: 'block' });
test.setTimeout(120_000);

const trialBilling = '/admin/billing-plan-picker-fixture?tab=billing';
const currentOperation = '4ab22719-9442-4e52-ac39-39301782d727';
const oldOperation = 'a710a345-73db-412e-aaaf-694ac2f319bf';

test('an admin maps distinct Dodo products and confirms the final catalog before publishing', async ({ page }, testInfo) => {
    const products = [
        { id: 'pdt_fixture_standard', name: 'Standard monthly', role: 'standard' },
        { id: 'pdt_fixture_standard_alt', name: 'Updated Standard monthly', role: 'standard' },
        { id: 'pdt_fixture_pro', name: 'Pro monthly', role: 'pro' },
        { id: 'pdt_fixture_access', name: 'Founder access', role: 'lifetime' },
        { id: 'pdt_fixture_usage', name: 'Founder mandate', role: 'lifetimeUsage' },
    ];
    const fixture = await mockAdmin(page, '/admin/dodo-products-fixture', name => {
        if (name === 'discoverDodoProducts') return { products };
        if (name === 'publishLocalOffers') return { id: 'fixture-publication' };
    });
    const publish = page.getByRole('button', { name: 'Verify and publish test catalog' });
    const confirmation = page.getByRole('checkbox', { name: /I reviewed the offer amounts/ });
    await expect(confirmation).toBeDisabled();
    await expect(publish).toBeDisabled();
    await page.getByRole('button', { name: 'Load Dodo products' }).click();
    const standard = page.getByLabel('Standard product', { exact: true });
    await standard.selectOption('pdt_fixture_standard');
    await page.getByLabel('Pro product', { exact: true }).selectOption('pdt_fixture_pro');
    await page.getByLabel('Founder access product', { exact: true }).selectOption('pdt_fixture_access');
    const mandate = page.getByLabel('Founder usage product', { exact: true });
    await expect(mandate.locator('option[value="pdt_fixture_access"]')).toHaveCount(0);
    await mandate.selectOption('pdt_fixture_usage');
    await confirmation.check();
    await expect(publish).toBeEnabled();
    await standard.selectOption('pdt_fixture_standard_alt');
    await expect(confirmation).not.toBeChecked();
    await expect(publish).toBeDisabled();
    for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(standard).toHaveValue('pdt_fixture_standard_alt');
        await expect(mandate).toHaveValue('pdt_fixture_usage');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`admin-dodo-picker-${width}.png`), fullPage: true });
    }
    await confirmation.check();
    await publish.click();
    await expect.poll(() => fixture.calls.filter(call => call.name === 'publishLocalOffers')).toHaveLength(1);
    const [discovery, publication] = fixture.calls.filter(call => ['discoverDodoProducts', 'publishLocalOffers'].includes(call.name));
    expect(discovery).toEqual({ name: 'discoverDodoProducts', args: ['fixture'] });
    expect(publication.args.slice(1)).toEqual([null, true, 'fixture']);
    const submitted = JSON.parse(String(publication.args[0]));
    expect(submitted).toEqual({
        ...adminOfferDraft,
        bindings: [
            { key: 'standard', productId: 'pdt_fixture_standard_alt' },
            { key: 'pro', productId: 'pdt_fixture_pro' },
            { key: 'lifetime', productId: 'pdt_fixture_access' },
        ],
        offers: adminOfferDraft.offers.map(offer => offer.key === 'lifetime' ? { ...offer, lifetimeUsageProductId: 'pdt_fixture_usage' } : offer),
    });
    expect(fixture.unexpected).toEqual([]);
});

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
            storageAddons: plan.interval === 'monthly' ? MANAGED_STORAGE_PACKS.map(pack => ({ ...pack, version: pack.key })) : undefined,
            overageBilling: 'postpaid', isPurchasable: true, usagePricing: {
                tier: plan.interval === 'lifetime' ? 'lifetime' : 'recurring', ready: true,
                currency: 'usd', minimumRecordingUsd: '0',
                transcriptionUsdPerWeightedMinute: String(tariff.weightedMinute), storageUsdPerGiB: String(tariff.storageGiB),
                providers: [{ id: 'gemini', name: 'Gemini', multiplier: MANAGED_LAUNCH_WEIGHTS.gemini,
                    usdPerMinute: (MANAGED_LAUNCH_WEIGHTS.gemini * tariff.weightedMinute).toFixed(3) }],
            },
        }));
        const fixture = await mockAdmin(page, '/admin/billing-plan-picker-fixture', name => {
            if (name === 'getUpgradeablePlans') return plans;
        });
        await page.getByRole('button', { name: 'Choose a plan', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Choose a plan' });
        for (const line of [
            '20 GiB storage included', '300 weighted minutes per month', '$0.05 per weighted minute', '$0.10 per GiB per month',
            '50 GiB storage included', '600 weighted minutes per month', '$0.04 per weighted minute', '$0.075 per GiB per month',
            'All storage and transcription are billed by usage.', '$0.035 per weighted minute', '$0.05 per GiB per month',
        ]) await expect(dialog.getByText(line, { exact: true })).toBeVisible();
        await expect(dialog.getByText('once + usage', { exact: true })).toBeVisible();
        await expect(dialog.getByText(/We collect usage quarterly or when it reaches \$30/)).toBeVisible();
        await dialog.locator('summary').filter({ hasText: 'Audio-minute rates by provider' }).nth(1).click();
        await expect(dialog.getByText('Gemini · $0.08 per audio minute (2× weight)', { exact: true })).toBeVisible();
        const packs = dialog.getByRole('combobox', { name: 'Standard extra storage' });
        for (const [key, total, due] of [['storage-50', '70', '13'], ['storage-500', '520', '39'], ['storage-250', '270', '25']]) {
            await packs.selectOption(key);
            await expect(dialog.getByText(`${total} GiB storage included`, { exact: true })).toBeVisible();
            await expect(dialog.getByText(`$${due} due today before tax`)).toBeVisible();
        }
        await expect(dialog.getByText('300 weighted minutes per month', { exact: true })).toBeVisible();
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
        let checkout: unknown;
        await page.route('**/api/billing/checkout', route => {
            checkout = route.request().postDataJSON();
            return route.fulfill({ json: { operationId: currentOperation } });
        });
        await page.route('**/api/billing/purchases/*', route => route.fulfill({ json: { operationId: currentOperation, status: 'pending' } }));
        await dialog.getByRole('button', { name: 'Choose Standard' }).click();
        await expect.poll(() => checkout).toMatchObject({ planKey: 'standard', storageAddonVersion: 'storage-250' });
        expect(fixture.unexpected).toEqual([]);
    });

    test(`independent usage consent and precise limits at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockAdmin(page, '/admin/storage-packs-fixture');
        const saved = { storage: true, transcription: false, monthlyLimitMinor: 1250 };
        const changes: unknown[] = [];
        await page.route('**/api/billing/settings', route => {
            changes.push(route.request().postDataJSON());
            return route.fulfill({ json: { success: true } });
        });
        await page.route('**/api/billing/status', route => route.fulfill({
            json: { ...storagePackBilling, postpaidOverage: { ...storagePackBilling.postpaidOverage, usage: saved } },
        }));
        const transcription = page.getByRole('switch', { name: 'Allow extra transcription' });
        const storage = page.getByRole('switch', { name: 'Allow extra storage' });
        await expect(transcription).not.toBeChecked();
        await expect(storage).not.toBeChecked();
        await storage.press('Space');
        const submit = page.getByRole('button', { name: 'Save usage settings' });
        const amount = page.getByLabel('Monthly usage limit (USD)');
        await amount.fill('12.503');
        await expect(submit).toBeDisabled();
        await amount.fill('12.50');
        await expect(submit).toBeEnabled();
        await submit.click();
        await expect.poll(() => changes).toEqual([{ usage: saved }]);
        await expect(amount).toHaveValue('12.5');
        await expect(transcription).not.toBeChecked();
        await expect(storage).toBeChecked();
        await expect(page.getByText('Usage settings saved')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`usage-controls-${width}.png`), fullPage: true });
        expect(fixture.unexpected).toEqual([]);
    });

    test(`Lifetime payment recovery preserves ownership at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        const fixture = await mockAdmin(page, '/admin/billing-fixture?lifetime');
        await expect(page.getByText('Your lifetime access is permanent.', { exact: false })).toBeVisible();
        await expect(page.getByText('Review your billing', { exact: true })).toBeVisible();
        await expect(page.getByText(/The last payment could not be completed/)).toBeVisible();
        await expect(page.getByRole('switch', { name: 'Allow paid transcription' })).toBeVisible();
        await expect(page.getByText('Payment to resolve before tax', { exact: true })).toBeVisible();
        await expect(page.getByText('We collect unpaid usage when it reaches $30.00 before tax.', { exact: false })).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`lifetime-recovery-${width}.png`), fullPage: true });
        await page.getByRole('button', { name: 'Open payment portal', exact: true }).click();
        await expect(page).toHaveURL(/usage=ready/);
        await expect(page.getByText('Review your billing', { exact: true })).toHaveCount(0);
        const usage = page.getByRole('region', { name: 'Usage charges' });
        await expect(usage.getByText('$2.40', { exact: true })).toBeVisible();
        await expect(usage.getByText('Remaining usage is due quarterly. Balances under $1.00 carry forward.', { exact: false })).toBeVisible();
        await expect(usage.getByText(/Estimated payment on/)).toBeVisible();
        await expect(usage.getByText('$2.40 before tax', { exact: true })).toBeVisible();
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
        await packs.getByRole('radio', { name: /^50 GiB extra/ }).check();
        await expect(packs.getByText('70 GiB total at renewal.', { exact: true })).toBeVisible();
        await packs.getByRole('button', { name: 'Schedule pack' }).click();
        await expect(packs.getByRole('status').filter({ hasText: '50 GiB is scheduled for renewal' })).toBeVisible();
        await expect(packs.getByText('20 GiB total storage, including 20 GiB from your plan.')).toBeVisible();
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

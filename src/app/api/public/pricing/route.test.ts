import test from 'node:test';
import assert from 'node:assert/strict';
import { usagePricePresentation } from '@/lib/billing/usage-presentation';
import { createUsageTariffSnapshot } from '@/lib/billing/usage-tariff';
import { billingEnabled } from '@/lib/config';
import { projectMarketingPricing } from '@/lib/marketing-pricing';
import { createPublicPricingHandler } from './handler';
import type { MarketingPricing } from '@/lib/marketing-pricing';

const storagePacks = [{ storageBytes: 42 * 1024 ** 3, amountMinor: 725, name: 'private name', version: 'private-version', productId: 'private-product' }];
const fixture: MarketingPricing = { trial: null, plans: [{
    key: 'standard', name: 'Standard', description: 'An example public plan.', price: 12, currency: 'USD', interval: 'monthly',
    storageBytes: 1024, weightedMinutes: 60, usage: null, storagePacks,
    checkout: { catalogVersion: 'private-catalog-version' }, overageBilling: 'postpaid',
}] };

test('pricing export contains only safe display fields and the configured app origin', async () => {
    const response = await createPublicPricingHandler({ enabled: () => true, load: async () => fixture,
        origin: () => 'https://app.example.com', now: () => new Date('2026-11-12T00:00:00Z') })();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    assert.equal(text.includes('private-catalog-version'), false);
    const body = JSON.parse(text);
    assert.equal(body.pricing.plans[0].available, true);
    assert.equal(body.pricing.plans[0].overageBilling, 'postpaid');
    assert.deepEqual(body.pricing.plans[0].storagePacks, [{ storageBytes: 42 * 1024 ** 3, amountMinor: 725 }]);
    assert.equal(body.sourceAppOrigin, 'https://app.example.com');
});

test('managed pricing exports configured provider weights at the published price per weighted block', async (t) => {
    for (const [name, value] of Object.entries({ NEXT_PUBLIC_ENABLE_BILLING: 'true',
        TRANSCRIPTION_PRICING_JSON: '{"soniox":2,"elevenlabs":4,"gemini":3,"openai_compat":0.1}' })) {
        const previous = process.env[name];
        process.env[name] = value;
        t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const common = { catalogVersion: 'test-catalog', usageTier: 'recurring', currency: 'usd' } as const;
    const transcription = createUsageTariffSnapshot({ ...common, kind: 'transcription', quantityUnit: 'weighted_15s_block',
        unitAmountDecimal: '0.875', minimumChargeMicros: 0 });
    const storage = createUsageTariffSnapshot({ ...common, kind: 'storage', quantityUnit: 'milliGiB',
        unitAmountDecimal: '0.0075', minimumChargeMicros: 0 });
    const usagePricing = usagePricePresentation('recurring', { transcription, storage });
    assert.equal(usagePricing.transcription?.unitAmountDecimal, '0.875');
    assert.equal(usagePricing.transcription?.usdPerUnit, '0.00875');

    const response = await createPublicPricingHandler({ enabled: billingEnabled, origin: () => 'https://app.example.com',
        load: async () => projectMarketingPricing([{ id: 'test-offer', key: 'standard', name: 'Standard', description: '', features: [],
            price: 12, currency: 'USD', interval: 'monthly', usagePricing }], null) })();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.pricing.plans[0].usage.transcriptionUsdPerWeightedMinute, '0.035');
    assert.equal(body.pricing.plans[0].usage.storageUsdPerGiB, '0.075');
    assert.deepEqual(body.pricing.plans[0].usage.providers, [
        { id: 'soniox', name: 'Soniox', multiplier: 2, usdPerMinute: '0.07' },
        { id: 'gemini', name: 'Gemini', multiplier: 3, usdPerMinute: '0.105' },
        { id: 'elevenlabs', name: 'ElevenLabs', multiplier: 4, usdPerMinute: '0.14' },
    ]);
});

test('self-host pricing export is disabled before any database read', async () => {
    const response = await createPublicPricingHandler({ enabled: () => false, load: async () => { throw new Error('Must not read'); },
        origin: () => { throw new Error('Must not resolve'); } })();
    assert.equal(response.status, 404);
});

test('failed or empty catalog exports never return a successful empty snapshot', async () => {
    for (const load of [async () => { throw new Error('Private database connection details'); }, async () => ({ trial: null, plans: [] })]) {
        const response = await createPublicPricingHandler({ enabled: () => true, load, origin: () => 'https://app.example.com' })();
        assert.equal(response.status, 503);
        assert.equal((await response.text()).includes('database'), false);
    }
});

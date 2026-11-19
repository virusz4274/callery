import assert from 'node:assert/strict';
import test from 'node:test';
import { publicAutomaticTopUp, publicBillingOperation, publicPlanChangeQuote } from './public-projection';

test('public top-up preferences can be sent back to the strict settings endpoint', () => {
    const preferences = { enabled: true, thresholdMinor: 100, amountMinor: 500, dailyCapMinor: 1000, monthlyCapMinor: 2000 };
    const stored = { ...preferences, consentedAt: new Date(), updatedAt: new Date() };
    assert.deepEqual(publicAutomaticTopUp(stored), preferences);
});

test('public plan changes omit Stripe settlement references and preserve the amounts and payment link', () => {
    const summary = publicBillingOperation({
        id: 'example-change', kind: 'plan_change', state: 'awaiting_payment', targetPlanKey: 'pro',
        amountDueMinor: 1000, currency: 'usd', createdAt: new Date(), updatedAt: new Date(),
        invoiceId: 'in_internal', paymentUrl: 'https://checkout.example.test/payment',
    });
    assert.equal(summary?.paymentUrl, 'https://checkout.example.test/payment');
    assert.equal(summary?.amountDueMinor, 1000);
    assert.equal(Object.hasOwn(summary!, 'invoiceId'), false);
    const internalQuote = {
        id: 'example-change', expiresAt: '2026-12-01T00:00:00Z', effectiveAt: '2026-11-18T00:00:00Z',
        targetPlanKey: 'pro', currency: 'usd', amountDueMinor: 1000, baseCreditMinor: 500,
        lines: [{ description: 'Unused service', amountMinor: -500 }], requiresPayment: true,
        storageOverageConsent: false, retainedStorageBytes: 0, rates: { storage: { priceId: 'price_internal' } },
    };
    const quote = publicPlanChangeQuote(internalQuote);
    assert.deepEqual(quote.lines, internalQuote.lines);
    assert.equal(Object.hasOwn(quote, 'rates'), false);
});

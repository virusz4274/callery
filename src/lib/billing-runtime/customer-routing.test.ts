import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryBillingDatabase, userFixture, fixtureUsageTariffs } from '@/test/billing-fixtures';
import { startDodoPlanCheckout } from './customer-routing';
import { startLocalWalletCheckout } from './local-wallet-checkout';
import { externalReference } from '@/lib/billing/providers/contract';
import { automaticTopupDefaults } from '@/lib/billing/automatic-topup';

const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'test-merchant' } as const;
const urls = { success: 'https://app.example.test/settings', cancel: 'https://app.example.test/settings' };

test('an unpublished Dodo checkout declines before recording a purchase', async t => {
    const settings = {
        DODO_PAYMENTS_BUSINESS_ID: scope.merchantAccount, DODO_PAYMENTS_BRAND_ID: 'test-brand',
        DODO_PAYMENTS_API_KEY: 'dodo_test_fixture', DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'),
        NEXT_PUBLIC_APP_URL: 'https://app.example.test', DODO_PAYMENTS_LIVE_ENABLED: 'false',
    };
    for (const [name, value] of Object.entries(settings)) {
        const previous = process.env[name];
        process.env[name] = value;
        t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const memory = new MemoryBillingDatabase();
    const user = userFixture();
    memory.collection('users').values.push({ ...user });
    await assert.rejects(startDodoPlanCheckout(user.authSubject, 'standard', 'unpublished', urls, memory.asDb()),
        /Publish approved offers before checking out/);
    assert.equal(memory.collection('billing_provider_purchases').values.length, 0);
});

test('a pending automatic charge blocks a new hosted wallet checkout under the account lease', async () => {
    const memory = new MemoryBillingDatabase();
    const now = new Date();
    const customer = externalReference(scope, 'customer', 'test-customer'), payment = externalReference(scope, 'payment', 'payment-base');
    const authorization = externalReference(scope, 'authorization', 'test-mandate');
    const user = userFixture({ localBilling: {
        version: 1, contractId: 'active-base', source: 'subscription', state: 'active', customer,
        offer: externalReference(scope, 'offer', 'test-plan'), initialPayment: payment,
        terms: { planKey: 'standard', catalogVersion: 'test-offer', price: { currency: 'USD', amountMinor: 1000 }, interval: 'month' },
        tariffs: fixtureUsageTariffs(), allowance: { storageBytes: 2000, transcriptionSeconds: 1000 }, activatedAt: now,
        subscription: externalReference(scope, 'subscription', 'test-contract'), paidThrough: { start: now, end: new Date(now.getTime() + 3600_000), payment },
    } });
    const current = { ...user, localAutomaticTopup: { ...automaticTopupDefaults, revision: 1,
        charge: { operationId: 'pending-auto', authorization, customer, amountMinor: 500, startedAt: now } } };
    memory.collection('users').values = [current];
    await assert.rejects(startLocalWalletCheckout(memory.asDb(), user.authSubject, 500, urls, async () => {
        assert.fail('A pending automatic collection must prevent provider resolution for manual checkout.');
    }), /An automatic top-up is awaiting confirmation/);
    assert.equal(memory.collection('billing_provider_purchases').values.length, 0);
});

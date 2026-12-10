import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { startDodoPlanCheckout } from './customer-routing';

const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'test-merchant' } as const;
const urls = { success: 'https://app.example.test/settings', cancel: 'https://app.example.test/settings' };

test('an unpublished Dodo checkout declines before recording a purchase', async t => {
    const settings = {
        DODO_PAYMENTS_BUSINESS_ID: scope.merchantAccount, DODO_PAYMENTS_BRAND_ID: 'test-brand',
        DODO_PAYMENTS_API_KEY: 'dodo_test_fixture', DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'),
        NEXT_PUBLIC_APP_URL: 'https://app.example.test', DODO_PAYMENTS_MODE: 'test', DODO_PAYMENTS_COLLECTION_ENABLED: 'true',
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

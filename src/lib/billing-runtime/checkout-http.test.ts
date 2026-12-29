import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { handleBillingCheckout } from './checkout-routing';

const appOrigin = 'https://app.example.com';

function request(origin: string, returnUrl?: string, extra: Record<string, unknown> = {}) {
    return new NextRequest(`${appOrigin}/api/billing/checkout`, {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ planKey: 'standard', catalogVersion: 'published-offer', returnUrl, ...extra }),
    });
}

test('checkout dispatch requires an app origin and keeps the provider return on the app', async t => {
    const previous = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => {
        if (previous === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
        else process.env.NEXT_PUBLIC_ENABLE_BILLING = previous;
    });
    const deps = { subject: async () => 'owner', profile: async () => userFixture(), database: async () => new MemoryBillingDatabase().asDb() };
    const rejected = await handleBillingCheckout(request('https://untrusted.example'), deps, async () => assert.fail('Unexpected checkout'));
    assert.equal(rejected.status, 403);
    const accepted = await handleBillingCheckout(request(appOrigin, 'https://untrusted.example/settings'), deps, async ({ urls }) => {
        assert.deepEqual(urls, { success: `${appOrigin}/settings?tab=billing`, cancel: `${appOrigin}/settings?tab=billing` });
        return { operationId: 'purchase', status: 'awaiting_provider' };
    });
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { operationId: 'purchase', status: 'awaiting_provider' });
    const storageAddonVersion = 'a'.repeat(64);
    for (const extra of [
        { storageAddonVersion, amountMinor: 1 }, { storageAddonVersion, replacementSubscription: true },
        { storageAddonVersion, planKey: 'lifetime' }, { storageAddonVersion: 'storage-500' },
    ]) {
        const invalid = await handleBillingCheckout(request(appOrigin, undefined, extra), deps, async () => assert.fail('Unexpected dispatch'));
        assert.equal(invalid.status, 400);
    }
    const pack = await handleBillingCheckout(request(appOrigin, undefined, { storageAddonVersion }), deps, async ({ body }) => {
        assert.equal(body.storageAddonVersion, storageAddonVersion);
        return { operationId: 'pack', status: 'awaiting_provider' };
    });
    assert.equal(pack.status, 202);
});

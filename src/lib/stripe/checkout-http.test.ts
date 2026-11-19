import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { checkoutPublishedStripePlan, handleStripeCheckout } from './checkout-http';
import { createCheckoutDispatch, handleBillingCheckout } from '@/lib/billing-runtime/checkout-routing';
import { MemoryBillingDatabase, planFixture, seedPublishedCatalogFixture, userFixture } from './test-support';

function setup(t: test.TestContext) {
    const previous = { billing: process.env.NEXT_PUBLIC_ENABLE_BILLING, origin: process.env.NEXT_PUBLIC_APP_URL,
        provider: process.env.BILLING_NEW_CHECKOUT_PROVIDER, pilot: process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON };
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true'; process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com';
    process.env.BILLING_NEW_CHECKOUT_PROVIDER = 'stripe';
    delete process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON;
    t.after(() => {
        if (previous.billing === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = previous.billing;
        if (previous.origin === undefined) delete process.env.NEXT_PUBLIC_APP_URL; else process.env.NEXT_PUBLIC_APP_URL = previous.origin;
        if (previous.provider === undefined) delete process.env.BILLING_NEW_CHECKOUT_PROVIDER; else process.env.BILLING_NEW_CHECKOUT_PROVIDER = previous.provider;
        if (previous.pilot === undefined) delete process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON; else process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON = previous.pilot;
    });
    const memory = new MemoryBillingDatabase(), plan = planFixture({ stripePriceId: 'price_published' });
    seedPublishedCatalogFixture(memory, [plan], 'audited-costs', 'published-bundle');
    const calls: { price: string; version?: string; success: string; cancel: string }[] = [];
    const dependencies = { subject: async () => 'owner', profile: async () => userFixture(), database: async () => memory.asDb(),
        checkout: async (_subject: string, selected: typeof plan, urls: { success: string; cancel: string }) => {
            calls.push({ price: selected.stripePriceId, version: selected.billingCatalogVersion, ...urls });
            return 'https://checkout.stripe.test/session';
        } };
    const request = (body: unknown, origin = 'https://app.example.com') => new NextRequest('https://app.example.com/api/stripe/checkout', {
        method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { memory, plan, calls, dependencies, request };
}

test('checkout HTTP sells the published offer without a mutable plan row and pins the displayed catalog', async t => {
    const { memory, plan, calls, dependencies, request } = setup(t);
    memory.collection('plans').values = [];
    const response = await handleStripeCheckout(request({ priceId: plan.stripePriceId, catalogVersion: plan.billingCatalogVersion,
        successUrl: 'https://attacker.example/return', cancelUrl: '/pricing?canceled=true' }), dependencies);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).url, 'https://checkout.stripe.test/session');
    assert.deepEqual(calls, [{ price: 'price_published', version: plan.billingCatalogVersion,
        success: 'https://app.example.com/settings?tab=billing&success=true', cancel: 'https://app.example.com/pricing?canceled=true' }]);
});

test('checkout HTTP ignores stale editable mappings and rejects mismatched or stale published selections', async t => {
    const { memory, plan, calls, dependencies, request } = setup(t);
    memory.collection('plans').values = [planFixture({ stripePriceId: 'price_stale' }) as unknown as Record<string, unknown>];
    assert.equal((await handleStripeCheckout(request({ priceId: 'price_published' }), dependencies)).status, 200);
    assert.equal((await handleStripeCheckout(request({ priceId: 'price_stale', planKey: plan.key }), dependencies)).status, 400);
    assert.equal((await handleStripeCheckout(request({ priceId: plan.stripePriceId, planKey: 'another-plan' }), dependencies)).status, 400);
    assert.equal((await handleStripeCheckout(request({ priceId: plan.stripePriceId, catalogVersion: 'previous-catalog' }), dependencies)).status, 409);
    memory.collection('billing_catalog_state').values[0].pausedPlanKeys = [plan.key];
    assert.equal((await handleStripeCheckout(request({ planKey: plan.key }), dependencies)).status, 400);
    assert.equal(calls.length, 1);
});

test('checkout HTTP blocks disabled billing, bad origins and unauthenticated requests before payment work', async t => {
    const { calls, dependencies, request } = setup(t);
    assert.equal((await handleStripeCheckout(request({ planKey: 'standard' }, 'https://attacker.example'), dependencies)).status, 403);
    assert.equal((await handleStripeCheckout(request({ planKey: 'standard' }), { ...dependencies, subject: async () => null })).status, 401);
    assert.equal((await handleStripeCheckout(request({}), dependencies)).status, 400);
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    assert.equal((await handleStripeCheckout(request({ planKey: 'standard' }), dependencies)).status, 403);
    assert.equal(calls.length, 0);
});

test('billing checkout accepts only a plan and current catalog identity and resolves the provider mapping on the server', async t => {
    const { plan, calls, dependencies, request } = setup(t);
    const selection = { planKey: plan.key, catalogVersion: plan.billingCatalogVersion };
    const checkout = (body: unknown) => handleBillingCheckout(request(body), dependencies, async ({ subject, body, urls, database }) =>
        checkoutPublishedStripePlan(await database(), subject, body, urls, dependencies.checkout));
    assert.equal((await checkout({ planKey: plan.key })).status, 400);
    assert.equal((await checkout({ ...selection, priceId: plan.stripePriceId })).status, 400);
    assert.equal((await checkout({ ...selection, catalogVersion: 'previous-catalog' })).status, 409);
    assert.equal(calls.length, 0);
    assert.equal((await checkout(selection)).status, 200);
    assert.equal(calls[0].price, plan.stripePriceId);
});

test('provider routing can return a pending purchase without opening a Stripe session', async t => {
    const { memory, plan, calls, dependencies, request } = setup(t);
    memory.collection('billing_catalog_state').values = [];
    const pending = { status: 'awaiting_provider', operationId: 'awaiting-test-checkout' } as const;
    const response = await handleBillingCheckout(request({ planKey: plan.key, catalogVersion: plan.billingCatalogVersion }), dependencies,
        async ({ body: { planKey, catalogVersion } }) => {
            assert.equal(planKey, plan.key);
            assert.equal(catalogVersion, plan.billingCatalogVersion);
            return pending;
        });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), pending);
    assert.equal(calls.length, 0);
});

test('canonical Dodo routing does not fall through to the available legacy Stripe offer when Dodo is paused', async t => {
    const { memory, plan, calls, dependencies, request } = setup(t);
    const saved = { key: process.env.DODO_PAYMENTS_API_KEY, live: process.env.DODO_PAYMENTS_LIVE_ENABLED };
    process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON = '["owner"]';
    delete process.env.DODO_PAYMENTS_API_KEY;
    delete process.env.DODO_PAYMENTS_LIVE_ENABLED;
    t.after(() => {
        if (saved.key !== undefined) process.env.DODO_PAYMENTS_API_KEY = saved.key;
        if (saved.live !== undefined) process.env.DODO_PAYMENTS_LIVE_ENABLED = saved.live;
    });
    const user = userFixture({ stripeCustomerId: undefined });
    memory.collection('users').values.push({ ...user });
    const response = await handleBillingCheckout(request({ planKey: plan.key, catalogVersion: plan.billingCatalogVersion }), { ...dependencies, profile: async () => user });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'New purchases with Dodo are paused.' });
    assert.equal(calls.length, 0);
});

test('checkout uses the registered provider saved on the account and fails closed without it', async t => {
    const { plan, calls, dependencies, request } = setup(t);
    const user = userFixture({ stripeCustomerId: undefined, billingProviderSelection: 'independent-fixture' });
    const body = { planKey: plan.key, catalogVersion: plan.billingCatalogVersion };
    const owned = { ...dependencies, profile: async () => user,
        database: async () => assert.fail('An unavailable provider must never load another provider’s catalog.') };
    const unavailable = await handleBillingCheckout(request(body), owned);
    assert.equal(unavailable.status, 409);
    assert.deepEqual(await unavailable.json(), { error: 'The saved payment connection is unavailable.' });

    const initial = { status: 'awaiting_provider', operationId: 'independent/submission#1' } as const;
    const registered = createCheckoutDispatch(new Map([[user.billingProviderSelection!, async () => ({ start: async input => {
        assert.equal(input.subject, user.authSubject);
        assert.equal(input.user.billingProviderSelection, 'independent-fixture');
        assert.deepEqual(input.body, body);
        return initial;
    } })]]));
    const response = await handleBillingCheckout(request(body), owned, registered);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), initial);
    assert.equal((await handleBillingCheckout(request({ ...body, replacementSubscription: true }), owned, registered)).status, 409);
    assert.equal((await handleStripeCheckout(request({ priceId: plan.stripePriceId }), owned)).status, 409);
    assert.equal(calls.length, 0);
});

test('legacy checkout cannot open a Stripe session for an account already claimed by another provider', async t => {
    const { plan, calls, dependencies, request } = setup(t);
    const response = await handleStripeCheckout(request({ priceId: plan.stripePriceId }), {
        ...dependencies, profile: async () => userFixture({ billingProviderSelection: 'dodo' }),
    });
    assert.equal(response.status, 409);
    assert.equal(calls.length, 0);
});

test('legacy checkout observes the new-account provider and preserves the existing Stripe path', async t => {
    const { plan, calls, dependencies, request } = setup(t);
    process.env.BILLING_NEW_CHECKOUT_PROVIDER = 'dodo';
    const response = await handleStripeCheckout(request({ priceId: plan.stripePriceId }), {
        ...dependencies, profile: async () => userFixture({ stripeCustomerId: undefined }),
        database: async () => assert.fail('Provider routing must reject the request before looking up a Stripe offer.'),
    });
    assert.equal(response.status, 409);
    assert.equal(calls.length, 0);
    assert.equal((await handleStripeCheckout(request({ priceId: plan.stripePriceId }), dependencies)).status, 200);
    assert.equal(calls.length, 1);
});

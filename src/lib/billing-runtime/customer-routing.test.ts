import assert from 'node:assert/strict';
import test from 'node:test';
import { getActiveCatalogBundle } from '@/lib/stripe/catalog-bundle';
import { MemoryBillingDatabase, planFixture, seedPublishedCatalogFixture, userFixture } from '@/lib/stripe/test-support';
import { releasePausedDodoSelection, startDodoPlanCheckout } from './customer-routing';
import { configuredDodoOffer } from './legacy-public-plans';
import { startLocalWalletCheckout } from './local-wallet-checkout';
import { checkoutProviderForAccount, defaultCheckoutProvider } from './provider-selection';
import { externalReference } from '@/lib/billing/providers/contract';
import { automaticTopupDefaults } from '@/lib/billing/automatic-topup';

test('Dodo opt-in only routes new eligible accounts and preserves existing Stripe ownership', () => {
    const optIn = { BILLING_NEW_CHECKOUT_PROVIDER: 'dodo' };
    const newAccount = userFixture({ stripeCustomerId: undefined });
    assert.equal(checkoutProviderForAccount(newAccount, {}), 'stripe');
    assert.equal(checkoutProviderForAccount(newAccount, optIn), 'dodo');
    assert.equal(checkoutProviderForAccount(userFixture(), optIn), 'stripe');
    assert.equal(checkoutProviderForAccount({ ...newAccount, stripeSubscriptionStatus: 'canceled' }, optIn), 'stripe');
    assert.equal(checkoutProviderForAccount({ ...newAccount, billingProviderSelection: 'dodo' }, {}), 'dodo');
});

test('the Dodo pilot selects exact new account IDs without changing the public default or claiming existing accounts', () => {
    const settings = { BILLING_NEW_CHECKOUT_PROVIDER: 'stripe', DODO_PAYMENTS_PILOT_SUBJECTS_JSON: '["pilot_buyer"]' };
    const candidate = userFixture({ authSubject: 'pilot_buyer', stripeCustomerId: undefined });
    assert.equal(defaultCheckoutProvider(settings), 'stripe');
    assert.equal(checkoutProviderForAccount(candidate, settings), 'dodo');
    assert.equal(checkoutProviderForAccount({ ...candidate, authSubject: `${candidate.authSubject}_2` }, settings), 'stripe');
    assert.equal(checkoutProviderForAccount({ ...candidate, stripeCustomerId: 'cus_existing' }, settings), 'stripe');
    assert.equal(checkoutProviderForAccount({ ...candidate, billingProviderSelection: 'dodo' }, {}), 'dodo');
    assert.throws(() => checkoutProviderForAccount(candidate, { ...settings, DODO_PAYMENTS_PILOT_SUBJECTS_JSON: '{"email":"pilot_buyer"}' }), /pilot account list/);
});

test('Dodo binds exact test offer terms and strips Stripe identifiers from local tariffs', async () => {
    const memory = new MemoryBillingDatabase();
    seedPublishedCatalogFixture(memory, [planFixture()], 'historical-fixture', 'sandbox-catalog');
    const bundle = (await getActiveCatalogBundle(memory.asDb()))!;
    const entry = bundle.plans[0];
    const scope = { provider: 'dodo', merchantAccount: 'example_business', environment: 'test' } as const;
    const binding = { planKey: 'standard', catalogVersion: entry.catalogVersion, productId: 'example_product', amountMinor: 1000 };
    const offer = configuredDodoOffer(bundle, entry, scope, binding);
    assert.deepEqual(offer.price, { currency: 'USD', amountMinor: 1000 });
    assert.equal(offer.offer.id, 'example_product');
    assert.equal(offer.tariffs.transcription.catalogVersion, entry.catalogVersion);
    assert.equal(Object.hasOwn(offer.tariffs.transcription, 'priceId'), false);
    assert.throws(() => configuredDodoOffer(bundle, entry, scope, { ...binding, amountMinor: 900 }), /not mapped/);
    assert.throws(() => configuredDodoOffer(bundle, entry, scope, { ...binding, catalogVersion: 'earlier' }), /not mapped/);
    assert.throws(() => configuredDodoOffer({ ...bundle, livemode: true }, entry, scope, binding), /not mapped/);
});

test('paused Dodo enrollment can unwind only after a terminal unpaid base attempt', async t => {
    const previous = process.env.BILLING_NEW_CHECKOUT_PROVIDER;
    const previousPilot = process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON;
    process.env.BILLING_NEW_CHECKOUT_PROVIDER = 'stripe';
    process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON = '["owner"]';
    t.after(() => {
        if (previous === undefined) delete process.env.BILLING_NEW_CHECKOUT_PROVIDER;
        else process.env.BILLING_NEW_CHECKOUT_PROVIDER = previous;
        if (previousPilot === undefined) delete process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON;
        else process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON = previousPilot;
    });
    const memory = new MemoryBillingDatabase();
    const user = userFixture({ stripeCustomerId: undefined, billingProviderSelection: 'dodo' });
    memory.collection('users').values = [user as unknown as Record<string, unknown>];
    assert.equal(await releasePausedDodoSelection(memory.asDb(), user.authSubject), false);
    const checkout = { subject: user.authSubject, purpose: 'subscription', status: 'needs_review' };
    memory.collection('billing_provider_purchases').values = [checkout];
    assert.equal(await releasePausedDodoSelection(memory.asDb(), user.authSubject), false);
    checkout.status = 'canceled';
    assert.equal(await releasePausedDodoSelection(memory.asDb(), user.authSubject), false);
    process.env.DODO_PAYMENTS_PILOT_SUBJECTS_JSON = '[]';
    assert.equal(await releasePausedDodoSelection(memory.asDb(), user.authSubject), true);
    assert.equal(memory.user().billingProviderSelection, undefined);
});

test('an unpublished Dodo checkout declines without looking up Stripe plans or creating a purchase', async t => {
    const settings = {
        DODO_PAYMENTS_BUSINESS_ID: 'test-merchant', DODO_PAYMENTS_BRAND_ID: 'test-brand',
        DODO_PAYMENTS_API_KEY: 'dodo_test_fixture', DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'),
        NEXT_PUBLIC_APP_URL: 'https://app.example.test', DODO_PAYMENTS_LIVE_ENABLED: 'false',
        BILLING_NEW_CHECKOUT_PROVIDER: 'dodo', DODO_PAYMENTS_TEST_OFFER_BINDINGS_JSON: '[]',
    };
    for (const [name, value] of Object.entries(settings)) {
        const previous = process.env[name];
        process.env[name] = value;
        t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const memory = new MemoryBillingDatabase();
    const user = userFixture({ stripeCustomerId: undefined });
    memory.collection('users').values.push({ ...user });
    const urls = { success: settings.NEXT_PUBLIC_APP_URL, cancel: settings.NEXT_PUBLIC_APP_URL };
    await assert.rejects(startDodoPlanCheckout(user.authSubject, 'standard', 'unpublished', urls, memory.asDb()),
        /Review and publish this test offer before checking out/);
    assert.equal(memory.tables.has('billing_catalog_state'), false);
    assert.equal(memory.user().billingProviderSelection, undefined);
    assert.equal(memory.collection('billing_provider_purchases').values.length, 0);
});

test('a pending automatic charge blocks a new hosted wallet checkout under the account lease', async () => {
    const memory = new MemoryBillingDatabase();
    const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'test-merchant' } as const;
    seedPublishedCatalogFixture(memory, [planFixture()], 'historical-fixture', 'sandbox-catalog');
    const bundle = (await getActiveCatalogBundle(memory.asDb()))!;
    const entry = bundle.plans[0];
    const terms = configuredDodoOffer(bundle, entry, scope, {
        planKey: entry.plan.key, catalogVersion: entry.catalogVersion, productId: 'test-plan', amountMinor: 1000,
    });
    const now = new Date();
    const customer = externalReference(scope, 'customer', 'test-customer'), payment = externalReference(scope, 'payment', 'payment-base');
    const authorization = externalReference(scope, 'authorization', 'test-mandate');
    const user = userFixture({ stripeCustomerId: undefined, billingProviderSelection: 'dodo', localBilling: {
        version: 1, contractId: 'active-base', source: 'subscription', state: 'active', customer, offer: terms.offer, initialPayment: payment,
        terms, tariffs: terms.tariffs, allowance: terms.allowance, activatedAt: now,
        subscription: externalReference(scope, 'subscription', 'test-contract'), paidThrough: { start: now, end: new Date(now.getTime() + 3600_000), payment },
    } });
    const current = { ...user, localAutomaticTopup: { ...automaticTopupDefaults, revision: 1,
        charge: { operationId: 'pending-auto', authorization, customer, amountMinor: 500, startedAt: now } } };
    memory.collection('users').values = [current as unknown as Record<string, unknown>];
    const urls = { success: 'https://app.example.test/settings', cancel: 'https://app.example.test/settings' };
    await assert.rejects(startLocalWalletCheckout(memory.asDb(), user.authSubject, 500, urls, async () => {
        assert.fail('A pending automatic collection must prevent provider resolution for manual checkout.');
    }), /An automatic top-up is awaiting confirmation/);
    assert.equal(memory.collection('billing_provider_purchases').values.length, 0);
});

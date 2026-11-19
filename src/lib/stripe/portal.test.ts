import test from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';
import { restrictedPortalConfiguration } from './portal';
import { stripeCustomerPortal } from '@/lib/billing/providers/stripe-portal';
import { externalReference, type PaymentProviderAdapter } from '@/lib/billing/providers/contract';

function configuration() {
    return { id: 'bpc_restricted', active: true, livemode: false, features: {
        customer_update: { enabled: false }, subscription_update: { enabled: false },
        payment_method_update: { enabled: true }, invoice_history: { enabled: true },
        subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
    } };
}
function stripeFor(value = configuration()) {
    const retrieved: string[] = [];
    const writes: Stripe.BillingPortal.SessionCreateParams[] = [];
    const stripe = { accounts: { retrieve: async () => ({ id: 'acct_fixture' }) },
        customers: { retrieve: async (id: string) => ({ id, livemode: false }) },
        billingPortal: { configurations: { retrieve: async (id: string) => { retrieved.push(id); return value; } },
            sessions: { create: async (params: Stripe.BillingPortal.SessionCreateParams) => {
                writes.push(params);
                return { customer: params.customer, configuration: params.configuration, livemode: false, url: 'https://billing.stripe.test/session' };
            } } } } as unknown as Stripe;
    return { retrieved, stripe, writes };
}

test('portal requires the explicitly retrieved restricted configuration instead of Dashboard defaults', async () => {
    const fixture = stripeFor();
    assert.equal(await restrictedPortalConfiguration(fixture.stripe, 'bpc_restricted'), 'bpc_restricted');
    assert.deepEqual(fixture.retrieved, ['bpc_restricted']);
    await assert.rejects(restrictedPortalConfiguration(fixture.stripe, ''), /STRIPE_PORTAL_CONFIGURATION_ID/);
    assert.equal(fixture.retrieved.length, 1, 'Missing configuration cannot silently select the default portal');
});

test('the typed Stripe portal keeps the restricted configuration and rejects wrong scope or origin before creation', async () => {
    const f = stripeFor(), origin = 'https://app.example.com', target = `${origin}/settings?tab=billing`;
    await assert.rejects(stripeCustomerPortal(f.stripe, origin, 'bpc_restricted', 'acct_wrong'), { code: 'unsupported' });
    const adapter: Pick<PaymentProviderAdapter, 'scope'> & Required<Pick<PaymentProviderAdapter, 'customerPortal'>> =
        await stripeCustomerPortal(f.stripe, origin, 'bpc_restricted', 'acct_fixture');
    const customer = externalReference(adapter.scope, 'customer', 'cus_fixture');
    await assert.rejects(adapter.customerPortal.create({ ...customer, environment: 'live' }, target), { code: 'invalid_request' });
    await assert.rejects(adapter.customerPortal.create(customer, 'https://example.net/settings'), { code: 'invalid_request' });
    assert.deepEqual(f.writes, []);
    assert.equal(await adapter.customerPortal.create(customer, target), 'https://billing.stripe.test/session');
    assert.deepEqual(f.writes, [{ customer: customer.id, return_url: target, configuration: 'bpc_restricted' }]);
});

test('portal rejects external plan changes, immediate cancellation, prorations and customer mutations', async () => {
    for (const change of [
        (value: ReturnType<typeof configuration>) => { value.features.subscription_update.enabled = true; },
        (value: ReturnType<typeof configuration>) => { value.features.customer_update.enabled = true; },
        (value: ReturnType<typeof configuration>) => { value.features.subscription_cancel.mode = 'immediately'; },
        (value: ReturnType<typeof configuration>) => { value.features.subscription_cancel.proration_behavior = 'create_prorations'; },
        (value: ReturnType<typeof configuration>) => { value.features.subscription_cancel.enabled = false; },
        (value: ReturnType<typeof configuration>) => { value.active = false; },
    ]) {
        const value = configuration(); change(value);
        await assert.rejects(restrictedPortalConfiguration(stripeFor(value).stripe, 'bpc_restricted'), /must allow only/);
    }
});

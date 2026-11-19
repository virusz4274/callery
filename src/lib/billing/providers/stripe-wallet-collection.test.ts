import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { externalReference } from './contract';
import { stripeLegacyWalletCollection, type StripeWalletCollectionIntent } from './stripe-wallet-collection';

const scope = { provider: 'stripe', merchantAccount: 'acct_fixture', environment: 'test' } as const;
const input: StripeWalletCollectionIntent = { operationId: 'wallet-attempt', subject: 'owner',
    customer: externalReference(scope, 'customer', 'cus_fixture'), amount: { currency: 'USD', amountMinor: 500 } };
const metadata = { authSubject: input.subject, topupAttemptId: input.operationId, purpose: 'usage_topup' };
const hosted = { mode: 'payment', customer: input.customer.id, client_reference_id: input.subject, metadata,
    line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: 500, product_data: { name: 'Archived usage credit' } } }],
    payment_intent_data: { metadata }, success_url: 'https://app.example.test/success', cancel_url: 'https://app.example.test/cancel',
} satisfies Stripe.Checkout.SessionCreateParams;
const automatic = { amount: 500, customer: input.customer.id, currency: 'usd', payment_method: 'pm_fixture', off_session: true, confirm: true, metadata,
} satisfies Stripe.PaymentIntentCreateParams;

function fixture() {
    const calls: unknown[] = [];
    let account = scope.merchantAccount as string, live = false, fail: 'ambiguous' | 'owned_payment' | 'foreign_payment' | undefined;
    const intent = { id: 'pi_attempt', amount: 500, currency: 'usd', livemode: false, metadata, customer: input.customer.id, status: 'succeeded' };
    const stripe = {
        accounts: { retrieve: async () => ({ id: account }) },
        customers: { retrieve: async () => ({ id: input.customer.id, livemode: live, metadata }) },
        checkout: { sessions: { create: async (params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => {
            calls.push({ params, options });
            return { id: 'cs_attempt', mode: 'payment', livemode: false, customer: input.customer.id, client_reference_id: input.subject,
                metadata, status: 'open', url: 'https://checkout.stripe.test/usage' };
        } } },
        paymentIntents: { create: async (params: Stripe.PaymentIntentCreateParams, options: Stripe.RequestOptions) => {
            calls.push({ params, options });
            if (fail === 'ambiguous') throw new Error('Response lost');
            if (fail) throw Object.assign(new Error('Declined'), { payment_intent: { ...intent, status: 'requires_payment_method',
                ...(fail === 'foreign_payment' ? { customer: 'cus_other' } : {}) } });
            return intent;
        } },
    } as unknown as Stripe;
    return { calls, stripe, account: (value: string) => { account = value; }, live: () => { live = true; }, fail: (value: typeof fail) => { fail = value; } };
}

test('legacy collection passes the exact frozen hosted and automatic requests with the legacy idempotency keys', async () => {
    const f = fixture();
    let authorized = 0;
    const adapter = stripeLegacyWalletCollection(f.stripe, scope, async () => { authorized++; });
    const session = await adapter.startHosted(input, hosted);
    assert.equal(session.open, true);
    assert.deepEqual(session.checkout, externalReference(scope, 'checkout', 'cs_attempt'));
    assert.deepEqual(await adapter.chargeSavedMethod(input, automatic), { payment: externalReference(scope, 'payment', 'pi_attempt'), succeeded: true });
    assert.deepEqual(f.calls, [
        { params: hosted, options: { idempotencyKey: 'usage-topup:wallet-attempt' } },
        { params: automatic, options: { idempotencyKey: 'automatic-usage-topup:wallet-attempt' } },
    ]);
    assert.equal(authorized, 2);
});

test('wrong merchant, customer mode, amount, or renewed authorization cannot submit a Stripe wallet payment', async () => {
    const f = fixture();
    const adapter = stripeLegacyWalletCollection(f.stripe, scope, async () => { throw new Error('Expired consent'); });
    await assert.rejects(adapter.chargeSavedMethod(input, { ...automatic, amount: 600 }), { code: 'invalid_request' });
    await assert.rejects(adapter.chargeSavedMethod(input, automatic), /Expired consent/);
    f.account('acct_other');
    await assert.rejects(adapter.startHosted(input, hosted), { code: 'unsupported' });
    f.account(scope.merchantAccount);
    f.live();
    await assert.rejects(adapter.chargeSavedMethod(input, automatic), { code: 'unsupported' });
    assert.deepEqual(f.calls, []);
});

test('only a scoped declined payment is recoverable from a Stripe submission error', async () => {
    const f = fixture(), adapter = stripeLegacyWalletCollection(f.stripe, scope, async () => {});
    f.fail('owned_payment');
    await assert.rejects(adapter.chargeSavedMethod(input, automatic), {
        code: 'uncertain', reference: externalReference(scope, 'payment', 'pi_attempt'),
    });
    for (const failure of ['foreign_payment', 'ambiguous'] as const) {
        f.fail(failure);
        await assert.rejects(adapter.chargeSavedMethod(input, automatic), { code: 'uncertain', reference: undefined });
    }
});

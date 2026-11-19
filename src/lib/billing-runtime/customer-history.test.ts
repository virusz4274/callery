import test from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';
import { Collections } from '@/lib/mongodb';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference } from '@/lib/billing/providers/contract';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { collectBillingHistory } from './customer-history';
import { createArchivedStripeHistory } from './stripe-customer-history';
import type { BillingMigration } from './migration-types';

const stripeScope = { provider: 'stripe', merchantAccount: 'acct_fixture', environment: 'test' } as const;
const dodo = { provider: 'dodo', merchantAccount: 'business_fixture', environment: 'test' } as const;
const date = new Date('2026-11-18T00:00:00Z');
const plan = prepareOfferPublication({
    offers: [{ key: 'standard', name: 'Standard', description: '', features: [], amountMinor: 1000, interval: 'month',
        storageBytes: 1024, weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
    bindings: [{ key: 'standard', productId: 'prod_fixture' }],
}, dodo).offers[0];

function fixture() {
    const memory = new MemoryBillingDatabase();
    const terms = { ...plan, offer: externalReference(dodo, 'offer', 'prod_fixture') };
    const payment = externalReference(dodo, 'payment', 'pay_fixture');
    const migration: BillingMigration = {
        version: 1, state: 'applied', authorizationId: 'authorized', reviewId: 'reviewed', sourceCheckpointId: 'checkpoint',
        sourceClearanceFingerprint: 'clearance', sourceScope: stripeScope, proposedCutoverAt: date, authorizedAt: date, checkoutUntil: date, appliedAt: date,
        destinationContractId: 'contract', destinationPayment: payment, destinationOffer: terms,
        retiredStripe: { stripeCustomerId: 'cus_archived', stripeSubscriptionId: 'sub_archived', overageConsent: false },
    };
    const user = userFixture({ billingMigration: migration, localBilling: {
        version: 1, state: 'active', source: 'subscription', contractId: 'contract', activatedAt: date,
        customer: externalReference(dodo, 'customer', 'cus_new'), subscription: externalReference(dodo, 'subscription', 'sub_new'),
        offer: terms.offer, terms, initialPayment: payment, tariffs: terms.tariffs, allowance: terms.allowance,
    } });
    delete user.stripeCustomerId;
    memory.collection(Collections.USERS).values.push({ ...user });
    const row = { id: 'in_historical', customer: 'cus_archived', livemode: false, currency: 'usd', created: date.valueOf() / 1000 - 1,
        amount_paid: 2500, amount_due: 5000, status: 'paid', number: 'ACCT-0001',
        hosted_invoice_url: 'https://invoice.stripe.com/i/receipt-link' };
    const invoices: string[] = [];
    const verified = { accounts: 0, customers: 0 };
    const payments = new Map<string, object>();
    const stripe = {
        accounts: { retrieve: async () => { verified.accounts++; return { id: stripeScope.merchantAccount }; } },
        customers: { retrieve: async (id: string) => { verified.customers++; return { id, livemode: false }; } },
        paymentIntents: { retrieve: async (id: string) => { assert.ok(payments.has(id)); return payments.get(id); } },
        invoices: { list: async (params: Stripe.InvoiceListParams) => {
            invoices.push(params.customer!);
            assert.equal((params.created as Stripe.RangeQueryParam).lte, date.valueOf() / 1000);
            return params.starting_after
                ? { data: [{ ...row, id: 'in_older', status: 'open', hosted_invoice_url: 'https://evil.example/checkout' }], has_more: false }
                : { data: [row], has_more: true };
        } },
    } as unknown as Pick<Stripe, 'accounts' | 'customers' | 'invoices' | 'paymentIntents'>;
    return { db: memory.asDb(), memory, user, row, stripe, invoices, verified, payments };
}

test('Stripe archive lists verified owned invoices using encrypted scope-bound pagination', async () => {
    const { db, user, stripe, invoices } = fixture();
    const first = await createArchivedStripeHistory(user, async () => db, () => stripe).invoices(12);
    assert.match(first.invoices[0].id, /^[a-f0-9]{64}$/);
    assert.equal(first.invoices[0].amount, 25);
    assert.equal(first.invoices[0].url, 'https://invoice.stripe.com/i/receipt-link');
    assert.equal(first.invoices[0].reference, 'ACCT-0001');
    assert.doesNotMatch(JSON.stringify(first), /cus_archived|acct_fixture|in_historical|authorized/);
    assert.ok(first.nextCursor);
    const older = await createArchivedStripeHistory(user, async () => db, () => stripe).invoices(12, first.nextCursor);
    assert.equal(older.invoices[0].amount, 50);
    assert.equal(older.invoices[0].url, undefined);
    assert.equal(older.nextCursor, undefined);
    assert.deepEqual(invoices, ['cus_archived', 'cus_archived']);
    await assert.rejects(createArchivedStripeHistory({ ...user, authSubject: 'different-owner' }, async () => db, () => {
        assert.fail('Cross-account archive cursor must not call Stripe.');
    }).invoices(12, first.nextCursor), /Reopen billing history/);
});

test('Stripe archive rejects wrong verified merchant, owner, and result mode', async () => {
    const { db, memory, user, stripe, row, invoices } = fixture();
    const unrelatedMerchant = { ...stripe, accounts: { retrieve: async () => ({ id: 'acct_other' }) } } as unknown as typeof stripe;
    await assert.rejects(createArchivedStripeHistory(user, async () => db, () => unrelatedMerchant).invoices(12), /could not be verified/);
    assert.deepEqual(invoices, []);
    const wrongInvoice = { ...stripe, invoices: { list: async () => ({ data: [{ ...row, livemode: true }], has_more: false }) } } as unknown as typeof stripe;
    await assert.rejects(createArchivedStripeHistory(user, async () => db, () => wrongInvoice).invoices(12), /could not be verified/);
    const wrongCustomer = { ...stripe, customers: { retrieve: async () => ({ id: 'cus_other', livemode: false }) } } as unknown as typeof stripe;
    await assert.rejects(createArchivedStripeHistory(user, async () => db, () => wrongCustomer).invoices(12), /could not be verified/);
    memory.collection(Collections.USERS).values.push({ ...user, authSubject: 'duplicate-owner' });
    await assert.rejects(createArchivedStripeHistory(user, async () => db, () => {
        assert.fail('Conflicting archived owner must not call Stripe.');
    }).invoices(12), /conflicting account owners/);
});

test('paid Stripe usage credit receipts use their own page and require an owned matching charge', async () => {
    const { db, memory, user, stripe, verified, payments } = fixture();
    const archive = createArchivedStripeHistory(user, async () => db, () => stripe);
    const attempts = memory.collection('billing_prepaid_topups');
    const newer = '00000000-0000-4000-8000-000000000002', older = '00000000-0000-4000-8000-000000000001';
    const addTopup = (id: string, intentId: string, kind: 'checkout' | 'automatic', offset: number, refunded = 0) => {
        const createdAt = new Date(date.valueOf() - offset);
        attempts.values.push({ _id: id, paymentIntentId: intentId, creditGrantId: 'grant', authSubject: user.authSubject,
            customerId: 'cus_archived', state: 'complete', currency: 'usd', amountMinor: 500, kind, createdAt });
        const intent = { id: intentId, currency: 'usd', amount_received: 500, status: 'succeeded',
            livemode: false, customer: 'cus_archived', metadata: { purpose: 'usage_topup', authSubject: user.authSubject, topupAttemptId: id },
            latest_charge: { id: 'ch_fixture', currency: 'usd', livemode: false, customer: 'cus_archived', payment_intent: intentId,
                paid: true, captured: true, amount_captured: 500, created: Math.floor(createdAt.valueOf() / 1000),
                disputed: false, amount_refunded: refunded, refunded: refunded === 500,
                receipt_url: 'https://pay.stripe.com/receipts/payment/receipt-link' } };
        payments.set(intentId, intent);
        return intent;
    };
    const intent = addTopup(newer, 'pi_newer', 'automatic', 1_000);
    addTopup(older, 'pi_older', 'checkout', 2_000, 150);
    attempts.values.push({ ...attempts.values[0], authSubject: 'different-owner', _id: 'private' });

    const [invoices, first] = await Promise.all([archive.invoices(1), archive.topups(1)]);
    assert.deepEqual(verified, { accounts: 1, customers: 1 }, 'archive feeds share one ownership verification per request');
    assert.equal(first.invoices[0].status, 'Paid');
    assert.equal(first.invoices[0].reference, 'Automatic usage credit purchase');
    assert.equal(first.invoices[0].url, 'https://pay.stripe.com/receipts/payment/receipt-link');
    assert.ok(first.nextCursor);
    assert.doesNotMatch(JSON.stringify(first), /pi_newer|cus_archived|00000000-0000-4000-8000-000000000002/);
    const olderPage = await archive.topups(1, first.nextCursor);
    assert.equal(olderPage.invoices[0].status, 'Partially refunded');
    assert.equal(olderPage.invoices[0].amount, 5);
    assert.equal(olderPage.nextCursor, undefined);
    await assert.rejects(archive.topups(1, invoices.nextCursor), /Reopen billing history/);
    await assert.rejects(archive.invoices(1, first.nextCursor), /Reopen billing history/);
    intent.latest_charge.customer = 'cus_unrelated';
    await assert.rejects(archive.topups(1), /could not be verified/);
});

test('history preserves available invoices or payments when the other provider is unavailable', async () => {
    const current = { invoices: [{ id: 'current', status: 'Paid' as const, date: '2026-11-20T00:00:00Z', amount: 10 }], nextPage: 2 };
    const archived = { invoices: [{ id: 'previous', status: 'Paid' as const, date: '2026-11-18T00:00:00Z', amount: 5 }], nextCursor: 'cursor' };
    const fail = () => { throw new Error('Upstream account detail'); };
    assert.deepEqual(await collectBillingHistory(async () => current, async () => archived), { ...current, archived });
    assert.deepEqual(await collectBillingHistory(fail, async () => archived), { invoices: [], unavailable: true, archived });
    assert.deepEqual(await collectBillingHistory(async () => current, fail), { ...current, archived: { invoices: [], unavailable: true } });
    assert.deepEqual(await collectBillingHistory(async () => current, async () => archived, fail), {
        ...current, archived, archivedTopups: { invoices: [], unavailable: true },
    });
    assert.deepEqual(await collectBillingHistory(async () => current), current);
});

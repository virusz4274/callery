import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, type Db } from 'mongodb';
import type Stripe from 'stripe';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference } from '@/lib/billing/providers/contract';
import type { BillingMigration } from '@/lib/billing-runtime/migration-types';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { financialAccountSnapshot, type FinancialSettlement } from './financial-settlement';
import { PREPAID_TOPUPS } from './prepaid-topup';
import { applyRetiredInvoiceSettlement, previewRetiredInvoiceSettlement, RetiredInvoiceReviewError } from './retired-invoice-settlement';
import { RETIRED_STRIPE_EVENTS, retainRetiredStripeDelivery } from './retired-source-events';
import { MemoryBillingDatabase, userFixture } from './test-support';

const now = new Date('2026-10-24T00:00:00Z');
const source = { provider: 'stripe', merchantAccount: 'acct_Retired', environment: 'test' } as const;
const destination = { provider: 'dodo', merchantAccount: 'business_destination', environment: 'test' } as const;
const request = { subject: 'owned:account', authorizationId: 'reviewed-migration', merchantAccount: source.merchantAccount,
    environment: source.environment, invoiceId: 'in_Debt' } as const;
const customerId = 'cus_Owner', subscriptionId = 'sub_Retired', intentId = 'pi_Debt', chargeId = 'ch_Collected', declineId = 'ch_Declined';
const payment = externalReference(destination, 'payment', 'pay_destination');
const offer = prepareOfferPublication({ offers: [{ key: 'standard', name: 'Standard', description: '', features: [],
    amountMinor: 1000, interval: 'month', storageBytes: 1024, weightedSeconds: 3600,
    storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }], bindings: [{ key: 'standard', productId: 'prod_destination' }] }, destination).offers[0];

function migratedUser() {
    const migration: BillingMigration = { version: 1, state: 'applied', authorizationId: request.authorizationId, reviewId: 'reviewed',
        sourceCheckpointId: 'checkpoint', sourceClearanceFingerprint: 'fingerprint', sourceScope: source, proposedCutoverAt: now,
        authorizedAt: now, checkoutUntil: now, appliedAt: now, destinationContractId: 'dodo-contract', destinationPayment: payment,
        destinationOffer: { ...offer, offer: externalReference(destination, 'offer', 'prod_destination') },
        retiredStripe: { stripeCustomerId: customerId, stripeSubscriptionId: subscriptionId,
            overageConsent: false, stripeSubscriptionStatus: 'canceled' } };
    const user = userFixture({ authSubject: request.subject, billingProviderSelection: 'dodo', billingMigration: migration,
        billingEntitlement: { source: 'subscription', reference: migration.destinationContractId, grantedAt: now },
        billingAccount: { version: 2, revision: 7, prepaidFundedMicros: 2_050_000, prepaidSpentMicros: 500_000, prepaidReservedMicros: 125_000,
            recognizedRevenueMicros: 500_000, recognizedCostMicros: 100_000, reservedCostMicros: 0,
            periods: {}, fundingLots: {}, reservations: {}, outbox: {}, receipts: {} } });
    delete user.stripeCustomerId;
    return user;
}

function providerFixture() {
    const account = { id: source.merchantAccount as string }, customer = { id: customerId, livemode: false, deleted: false };
    const subscription = { id: subscriptionId, customer: customerId, status: 'canceled', livemode: false };
    const invoice = { id: request.invoiceId, customer: customerId, parent: { subscription_details: { subscription: subscriptionId } },
        livemode: false, currency: 'usd', billing_reason: 'subscription_cycle', status: 'paid', amount_remaining: 0, amount_due: 1000,
        amount_paid: 1000, total: 1000, next_payment_attempt: null, amount_overpaid: 0, starting_balance: 0, ending_balance: 0,
        pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0 };
    const allocation = { id: 'inpay_Debt', invoice: invoice.id, livemode: false, currency: 'usd', status: 'paid', amount_paid: 1000 as number | null,
        payment: { type: 'payment_intent', payment_intent: intentId } };
    const intent = { id: intentId, customer: customerId, livemode: false, currency: 'usd', status: 'succeeded', amount_received: 1000, latest_charge: chargeId };
    const paid = { id: chargeId, customer: customerId, payment_intent: intentId, livemode: false, currency: 'usd', status: 'succeeded',
        paid: true, captured: true, amount_captured: 1000, amount_refunded: 0, refunded: false, disputed: false };
    const declined = { ...paid, id: declineId, status: 'failed', paid: false, captured: false, amount_captured: 0 };
    const charges = [paid, declined];
    const refunds: { id: string; charge: string; payment_intent: string; currency: string; amount: number; status: string }[] = [];
    const disputes: { id: string; charge: string; payment_intent: string; currency: string; amount: number; status: string; livemode: boolean }[] = [];
    const notes: Array<{ id: string; customer: string; invoice: string; livemode: boolean; currency: string; status: string;
        amount: number; pre_payment_amount: number; post_payment_amount: number; customer_balance_transaction: string | null;
        out_of_band_amount: number | null; refunds: { refund: string; amount_refunded: number }[] }> = [];
    const page = <T>(data: T[]) => ({ data, has_more: false });
    const client = {
        accounts: { retrieve: async (id: null) => { assert.equal(id, null); return account; } },
        customers: { retrieve: async (id: string) => { assert.equal(id, customerId); return customer; } },
        subscriptions: { retrieve: async (id: string) => { assert.equal(id, subscriptionId); return subscription; } },
        invoices: { retrieve: async (id: string) => { assert.equal(id, invoice.id); return invoice; } },
        invoicePayments: { list: async ({ invoice: id }: Stripe.InvoicePaymentListParams) => { assert.equal(id, invoice.id); return page([allocation]); } },
        creditNotes: { list: async ({ invoice: id }: Stripe.CreditNoteListParams) => { assert.equal(id, invoice.id); return page(notes); } },
        paymentIntents: { retrieve: async (id: string) => { assert.equal(id, intent.id); return intent; } },
        charges: { list: async ({ payment_intent }: Stripe.ChargeListParams) => { assert.equal(payment_intent, intent.id); return page(charges); },
            retrieve: async (id: string) => { assert.equal(id, chargeId); return paid; } },
        refunds: { list: async ({ charge }: Stripe.RefundListParams) => { assert.equal(charge, chargeId); return page(refunds); } },
        disputes: { list: async ({ charge }: Stripe.DisputeListParams) => { assert.equal(charge, chargeId); return page(disputes); } },
    } as unknown as Parameters<typeof previewRetiredInvoiceSettlement>[1];
    return { client, account, customer, subscription, invoice, intent, allocation, paid, declined, charges, refunds, disputes, notes };
}

async function record(db: Db, stripe: ReturnType<typeof providerFixture>['client'], type: Stripe.Event.Type, providerId: string, object: Record<string, unknown>) {
    const event = { id: providerId, type, livemode: false, created: +now / 1000, data: { object } } as unknown as Stripe.Event;
    assert.equal(await retainRetiredStripeDelivery(db, stripe, event), true);
}

async function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb(), user = migratedUser(), provider = providerFixture();
    await db.collection<User>(Collections.USERS).insertOne(user);
    await record(db, provider.client, 'invoice.payment_failed', 'evt_Debt', { id: request.invoiceId, object: 'invoice', customer: customerId });
    return { db, user, ...provider, journal: memory.collection(RETIRED_STRIPE_EVENTS) };
}

test('a paid Stripe invoice closes its declined attempts once and leaves the Dodo account and unrelated rows intact', async () => {
    const { db, client, journal, user } = await fixture();
    await record(db, client, 'charge.failed', 'evt_OldCard', { id: declineId, object: 'charge', customer: customerId });
    await record(db, client, 'invoice.payment_failed', 'evt_Other', { id: 'in_Other', object: 'invoice', customer: customerId });
    const initial = await previewRetiredInvoiceSettlement(db, client, request);
    assert.equal(initial.pending, 2);
    assert.equal(initial.evidence.disposition, 'paid');
    assert.equal(initial.evidence.settledMinor, 1000);
    assert.deepEqual(initial.evidence.allocations[0].failedChargeIds, [declineId]);
    await record(db, client, 'invoice.paid', 'evt_Collected', { id: request.invoiceId, object: 'invoice', customer: customerId });
    await assert.rejects(applyRetiredInvoiceSettlement(db, client, request, initial.proof, now), /evidence changed/);
    const current = await previewRetiredInvoiceSettlement(db, client, request);
    const applied = await applyRetiredInvoiceSettlement(db, client, request, current.proof, now);
    assert.equal(applied.reconciled, 3);
    assert.equal((await applyRetiredInvoiceSettlement(db, client, request, current.proof, now)).reconciled, 0);
    await record(db, client, 'invoice.paid', 'evt_Collected', { id: request.invoiceId, object: 'invoice', customer: customerId });
    assert.equal(journal.values.filter(row => row.reviewState === 'reconciled').length, 3);
    assert.equal(journal.values.find(row => row.resourceId === 'in_Other')?.reviewState, 'needs_review');
    assert.deepEqual(await db.collection<User>(Collections.USERS).findOne({ authSubject: user.authSubject }), user);
});

test('a concluded void invoice clears only zero-cash canceled allocations and historical declines', async () => {
    const { db, client, invoice, allocation, intent, charges, declined } = await fixture();
    Object.assign(invoice, { status: 'void', amount_due: 0, amount_paid: 0 });
    Object.assign(allocation, { status: 'canceled', amount_paid: null });
    Object.assign(intent, { status: 'canceled', amount_received: 0, latest_charge: declineId });
    charges.splice(0, charges.length, declined);
    await record(db, client, 'charge.failed', 'evt_DeclinedOld', { id: declineId, object: 'charge', customer: customerId });
    const preview = await previewRetiredInvoiceSettlement(db, client, request);
    assert.equal(preview.evidence.disposition, 'void');
    assert.equal(preview.evidence.settledMinor, 0);
    assert.equal((await applyRetiredInvoiceSettlement(db, client, request, preview.proof, now)).reconciled, 2);
    intent.status = 'requires_payment_method';
    await assert.rejects(previewRetiredInvoiceSettlement(db, client, request), /canceled invoice payment/);
});

function applyFixtureCredits(provider: ReturnType<typeof providerFixture>) {
    const { invoice, allocation, intent, paid, refunds, notes } = provider;
    Object.assign(invoice, { amount_due: 800, amount_paid: 800, pre_payment_credit_notes_amount: 200, post_payment_credit_notes_amount: 125 });
    allocation.amount_paid = 800;
    intent.amount_received = 800;
    Object.assign(paid, { amount_captured: 800, amount_refunded: 125 });
    refunds.push({ id: 're_Original', charge: chargeId, payment_intent: intentId, currency: 'usd', amount: 125, status: 'succeeded' });
    notes.push({ id: 'cn_Pre', customer: customerId, invoice: invoice.id, livemode: false, currency: 'usd', status: 'issued', amount: 200,
        pre_payment_amount: 200, post_payment_amount: 0, customer_balance_transaction: null, out_of_band_amount: null, refunds: [] });
    notes.push({ ...notes[0], id: 'cn_Post', amount: 125, pre_payment_amount: 0, post_payment_amount: 125,
        refunds: [{ refund: refunds[0].id, amount_refunded: 125 }] });
}

test('verified credit notes balance original pre-payment reduction and returned post-payment cash', async () => {
    const fixtureData = await fixture(), { db, client, notes, refunds, paid, journal } = fixtureData;
    applyFixtureCredits(fixtureData);
    await record(db, client, 'credit_note.created', 'evt_PostCredit', { id: notes[1].id, object: 'credit_note', customer: customerId, invoice: request.invoiceId });
    await record(db, client, 'refund.updated', 'evt_Returned', { id: refunds[0].id, object: 'refund', charge: paid.id });
    const preview = await previewRetiredInvoiceSettlement(db, client, request);
    assert.equal(preview.evidence.disposition, 'credited');
    assert.deepEqual([preview.evidence.dueMinor, preview.evidence.settledMinor, preview.evidence.refundMinor,
        preview.evidence.prePaymentCreditMinor, preview.evidence.postPaymentCreditMinor], [800, 800, 125, 200, 125]);
    assert.equal((await applyRetiredInvoiceSettlement(db, client, request, preview.proof, now)).reconciled, 3);
    assert.equal(journal.values.find(row => row.eventType === 'credit_note.created')?.relatedInvoiceId, request.invoiceId);
});

test('wrong scope, disputed cash, unexplained debt, and mismatched or balance-credit notes stay in review', async t => {
    for (const scenario of ['wrong merchant', 'wrong payment mode', 'other subscription', 'open debt', 'pending refund', 'lost dispute',
        'unverified credit', 'customer balance', 'unsupported payment', 'partial provider listing', 'existing wallet deposit'] as const) {
        await t.test(scenario, async () => {
            const data = await fixture(), { db, client, account, invoice, allocation, intent, paid, disputes, refunds, notes, journal } = data;
            applyFixtureCredits(data);
            switch (scenario) {
                case 'wrong merchant': account.id = 'acct_Wrong'; break;
                case 'wrong payment mode': intent.livemode = true; break;
                case 'other subscription': invoice.parent.subscription_details.subscription = 'sub_Elsewhere'; break;
                case 'open debt': invoice.status = 'open'; break;
                case 'pending refund': refunds[0].status = 'pending'; break;
                case 'lost dispute':
                    paid.disputed = true;
                    disputes.push({ id: 'dp_Lost', charge: paid.id, payment_intent: intent.id, currency: 'usd', amount: 800, status: 'lost', livemode: false });
                    break;
                case 'unverified credit': notes[1].refunds[0].amount_refunded = 100; break;
                case 'customer balance': notes[1].customer_balance_transaction = 'cbtxn_SomeCredit'; break;
                case 'unsupported payment': allocation.payment.type = 'payment_record'; break;
                case 'partial provider listing':
                    client.creditNotes.list = (async () => ({ has_more: true, data: notes })) as unknown as typeof client.creditNotes.list;
                    break;
                case 'existing wallet deposit':
                    await db.collection(PREPAID_TOPUPS).insertOne({ authSubject: request.subject, customerId, paymentIntentId: intent.id, state: 'complete' });
                    break;
            }
            await assert.rejects(previewRetiredInvoiceSettlement(db, client, request), RetiredInvoiceReviewError);
            assert.equal(journal.values[0].reviewState, 'needs_review');
        });
    }
});

test('standalone Mongo reconciles an erased source invoice and only wakes the matching closeout review across replays', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async () => {
    const client = await MongoClient.connect(process.env.VOSIFT_TEST_MONGODB_URI!);
    const db = client.db(`callery_retired_invoice_${randomUUID().replaceAll('-', '')}`);
    try {
        const owner = financialAccountSnapshot(migratedUser());
        const { client: stripe } = providerFixture();
        await db.collection(Collections.BILLING_DELETED_ACCOUNTS).insertOne(owner);
        await record(db, stripe, 'invoice.payment_failed', 'evt_Debt', { id: request.invoiceId, object: 'invoice', customer: customerId });
        const settlements = db.collection<FinancialSettlement>('billing_settlements');
        const nextCheckAt = new Date(+now + 3_600_000);
        await settlements.updateOne({ _id: request.subject }, { $set: { state: 'review', lastError: 'retired_provider_payment_review', nextCheckAt } });
        const preview = await previewRetiredInvoiceSettlement(db, stripe, request);
        const results = await Promise.all([applyRetiredInvoiceSettlement(db, stripe, request, preview.proof, now),
            applyRetiredInvoiceSettlement(db, stripe, request, preview.proof, now)]);
        assert.equal(results.reduce((sum, result) => sum + result.reconciled, 0), 1);
        assert.equal((await db.collection(RETIRED_STRIPE_EVENTS).findOne({ resourceId: request.invoiceId }))?.invoiceSettlement.proof, preview.proof);
        assert.equal(+(await settlements.findOne({ _id: request.subject }))!.nextCheckAt!, +now);
        assert.deepEqual(await db.collection(Collections.BILLING_DELETED_ACCOUNTS).findOne({ authSubject: request.subject }), owner);
        await settlements.updateOne({ _id: request.subject }, { $set: { lastError: 'outstanding_payment_review', nextCheckAt } });
        assert.equal((await applyRetiredInvoiceSettlement(db, stripe, request, preview.proof, now)).reconciled, 0);
        assert.equal(+(await settlements.findOne({ _id: request.subject }))!.nextCheckAt!, +nextCheckAt);
    } finally { await db.dropDatabase(); await client.close(); }
});

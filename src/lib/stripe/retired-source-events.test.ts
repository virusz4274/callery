import test from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';
import { Collections } from '@/lib/mongodb';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference } from '@/lib/billing/providers/contract';
import type { BillingMigration } from '@/lib/billing-runtime/migration-types';
import { financialAccountSnapshot } from './financial-settlement';
import { findRetiredStripeAccount, recheckRetiredStripeReversalEvents, retainRetiredStripeDelivery } from './retired-source-events';
import { creditBaseFunds, creditPrepaidFunds, getPrepaidState } from './ledger';
import { MemoryBillingDatabase, userFixture } from './test-support';
import { hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { hasBillingIssue } from '@/lib/access-control-common';

const source = { provider: 'stripe', merchantAccount: 'acct_source', environment: 'test' } as const;
const destination = { provider: 'dodo', merchantAccount: 'business_destination', environment: 'test' } as const;
const date = new Date('2026-11-18T00:00:00Z');
const plan = prepareOfferPublication({
    offers: [{ key: 'standard', name: 'Standard', description: '', features: [], amountMinor: 1000, interval: 'month',
        storageBytes: 1024, weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
    bindings: [{ key: 'standard', productId: 'prod_destination' }],
}, destination).offers[0];

function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const migration: BillingMigration = {
        version: 1, state: 'applied', authorizationId: 'authorized', reviewId: 'reviewed', sourceCheckpointId: 'checkpoint',
        sourceClearanceFingerprint: 'clearance', sourceScope: source, proposedCutoverAt: date, authorizedAt: date, checkoutUntil: date, appliedAt: date,
        destinationContractId: 'dodo-contract', destinationPayment: externalReference(destination, 'payment', 'pay_destination'),
        destinationOffer: { ...plan, offer: externalReference(destination, 'offer', 'prod_destination') },
        retiredStripe: { stripeCustomerId: 'cus_retired', stripeSubscriptionId: 'sub_retired', overageConsent: false, stripeSubscriptionStatus: 'canceled',
            billingPaidBasePeriod: { customerId: 'cus_retired', subscriptionId: 'sub_retired', customerGeneration: 0, invoiceId: 'in_final',
                basePriceId: 'price_orig', start: new Date('2026-10-18T00:00:00Z'), end: date } },
    };
    const user = userFixture({ billingProviderSelection: 'dodo', billingMigration: migration,
        billingEntitlement: { source: 'subscription', reference: 'dodo-contract', grantedAt: date } });
    delete user.stripeCustomerId;
    memory.collection(Collections.USERS).values.push({ ...user });
    const stripe = {
        accounts: { retrieve: async () => ({ id: source.merchantAccount }) },
        charges: { retrieve: async () => ({ id: 'ch_old', livemode: false, customer: 'cus_retired' }) },
    } as unknown as Pick<Stripe, 'accounts' | 'charges' | 'disputes' | 'refunds'>;
    return { memory, db, user, stripe };
}

function delivery(type: Stripe.Event.Type, object: Stripe.Event.Data['object'] | Record<string, unknown>, id = 'evt_old', live = false) {
    return { id, type, livemode: live, created: date.valueOf() / 1000, data: { object } } as unknown as Stripe.Event;
}

test('late cancellation and final invoice stay with the retired Stripe contract after Dodo activation', async () => {
    const { memory, db, user, stripe } = fixture();
    const cancellation = delivery('customer.subscription.deleted', { object: 'subscription', id: 'sub_retired', status: 'canceled', customer: 'cus_retired' });
    assert.equal(await retainRetiredStripeDelivery(db, stripe, cancellation), true);
    assert.equal(await retainRetiredStripeDelivery(db, stripe, cancellation), true);
    assert.equal(await retainRetiredStripeDelivery(db, stripe, delivery('invoice.paid', { object: 'invoice', id: 'in_final', customer: 'cus_retired' }, 'evt_final')), true);
    const history = memory.collection('billing_retired_stripe_events').values;
    assert.equal(history.length, 2);
    assert.ok(history.every(row => row.reviewState === 'observed' && row.sourceSubscriptionId === 'sub_retired'));
    assert.deepEqual(memory.user().billingEntitlement, user.billingEntitlement);
    assert.equal(memory.user().stripeCustomerId, undefined);
    assert.equal(await retainRetiredStripeDelivery(db, stripe, delivery('invoice.paid', { object: 'invoice', id: 'in_other', customer: 'cus_retired' }, 'evt_other', true)), false);
});

test('a late refund after personal erasure keeps source ownership and needs separate financial review', async () => {
    const { memory, db, user, stripe } = fixture();
    memory.collection(Collections.USERS).values = [];
    await db.collection(Collections.BILLING_DELETED_ACCOUNTS).insertOne(financialAccountSnapshot(user));
    const retired = await findRetiredStripeAccount(db, 'cus_retired', 'test', source.merchantAccount);
    assert.equal(retired?.subject, user.authSubject);
    const refund = delivery('refund.updated', { object: 'refund', id: 're_old', charge: 'ch_old' });
    assert.equal(await retainRetiredStripeDelivery(db, stripe, refund), true);
    assert.equal(memory.collection('billing_retired_stripe_events').values[0].reviewState, 'needs_review');
    assert.equal(memory.collection('billing_retired_stripe_events').values[0].relatedChargeId, 'ch_old');
    const erased = await db.collection(Collections.BILLING_DELETED_ACCOUNTS).findOne({ authSubject: user.authSubject });
    assert.equal(erased?.email, undefined);
    assert.equal(erased?.billingEntitlement?.reference, 'dodo-contract');
    const wrongMerchant = { ...stripe, accounts: { retrieve: async () => ({ id: 'acct_other' }) } } as unknown as typeof stripe;
    await assert.rejects(retainRetiredStripeDelivery(db, wrongMerchant, refund), /different migration source/);
    assert.equal(memory.collection('billing_retired_stripe_events').values.length, 1);
});

test('a legacy funding worker cannot post another credit after ownership changes', async () => {
    const { db, memory, user } = fixture();
    await assert.rejects(creditBaseFunds(user.authSubject, { id: 'stripe-invoice:in_old', reference: 'in_old',
        kind: 'base', amountMicros: 5_000_000 }, db), /retired source/);
    await assert.rejects(creditPrepaidFunds(user.authSubject, { id: 'stripe-credit-grant:cg_old', source: 'stripe',
        reference: 'cg_old', amountMicros: 5_000_000 }, db), /retired source/);
    assert.equal(getPrepaidState(memory.user()).fundedMicros, 0);
    assert.equal(memory.user().billingEntitlement?.reference, 'dodo-contract');
});

async function migratedWalletFixture(spentMicros = 0, reservedMicros = 0) {
    const { db, memory, user, stripe } = fixture();
    const migration = memory.user().billingMigration!;
    migration.walletRetirementReviewId = 'wallet-review';
    const deposit = { _id: 'topup_original', authSubject: user.authSubject, customerId: 'cus_retired',
        paymentIntentId: 'pi_old', creditGrantId: 'credgr_old', state: 'complete', currency: 'usd', amountMinor: 500 };
    await db.collection<typeof deposit>('billing_prepaid_topups').insertOne(deposit);
    const original = { id: 'stripe-original', reference: 'credgr_old', source: 'stripe', kind: 'prepaid', amountMicros: 5_000_000,
        creditedMicros: 0, spentMicros, costMicros: 0, reservedCostMicros: 0, createdAt: date } as const;
    memory.user().billingAccount = { version: 2, revision: 0, prepaidFundedMicros: 5_000_000, prepaidSpentMicros: spentMicros, prepaidReservedMicros: reservedMicros,
        recognizedRevenueMicros: spentMicros, recognizedCostMicros: 0, reservedCostMicros: 0, fundingLots: { original }, reservations: {}, periods: {}, outbox: {}, receipts: {} };
    const charge = { id: 'ch_old', livemode: false, customer: 'cus_retired', payment_intent: 'pi_old', disputed: false, paid: true,
        status: 'succeeded', currency: 'usd', amount_captured: 500, amount_refunded: 0 };
    const refunds: Stripe.Refund[] = [];
    const disputes: Stripe.Dispute[] = [];
    const client = { ...stripe, charges: { retrieve: async () => charge }, refunds: { list: async () => ({ data: refunds, has_more: false }) },
        disputes: { list: async () => ({ data: disputes, has_more: false }) } } as unknown as typeof stripe;
    const record = (type: Stripe.Event.Type, id: string, object = 'refund') => retainRetiredStripeDelivery(db, client, delivery(type,
        { object, id: object === 'charge' ? 'ch_old' : id, ...(object === 'charge' ? { customer: 'cus_retired' } : { charge: 'ch_old' }) }, id));
    const refund = (id: string, amount: number, status: string) => ({ id, amount, status, currency: 'usd', payment_intent: 'pi_old', charge: 'ch_old' }) as Stripe.Refund;
    return { memory, db, client, charge, refunds, disputes, record, refund, user };
}

test('late Stripe refunds debit the carried deposit once and flag only already spent value as debt', async () => {
    const { memory, charge, refunds, record, refund, user } = await migratedWalletFixture(1_750_000);
    charge.amount_refunded = 200;
    refunds.push(refund('re_first', 200, 'succeeded'));
    assert.equal(await record('charge.refunded', 'event_first', 'charge'), true);
    assert.equal(await record('refund.updated', 'event_duplicate'), true);
    assert.equal(getPrepaidState(memory.user()).availableMicros, 1_250_000);
    assert.equal(memory.user().billingAccount?.revision, 1);
    assert.equal(hasBlockingFinancialReview(memory.user().billingAccount), false);

    charge.amount_refunded = 500;
    refunds.push(refund('re_last', 300, 'succeeded'));
    await record('refund.updated', 'event_last');
    await record('refund.updated', 'event_first');
    const account = memory.user().billingAccount!;
    assert.equal(account.fundingLots.original.revokedMicros, 3_250_000);
    assert.equal(account.prepaidFundedMicros, 1_750_000);
    assert.equal(account.prepaidSpentMicros, 1_750_000);
    assert.equal(account.revision, 2);
    assert.equal(Object.values(account.retiredWalletReviews ?? {})[0]?.debtMicros, 1_750_000);
    assert.deepEqual(memory.user().billingEntitlement, user.billingEntitlement);
    assert.equal(memory.user().billingRecovery, undefined);
});

test('pending and disputed Stripe reversals hold the migrated wallet without debiting or rewriting paid access', async () => {
    const { memory, db, client, charge, refunds, disputes, record, refund } = await migratedWalletFixture(0, 4_000_000);
    charge.amount_refunded = 300;
    refunds.push(refund('re_pending', 300, 'pending'));
    await record('refund.created', 'event_pending');
    assert.equal(memory.user().billingAccount?.prepaidFundedMicros, 5_000_000);
    assert.equal(hasBlockingFinancialReview(memory.user().billingAccount), true);

    charge.amount_refunded = 0;
    refunds[0].status = 'failed';
    charge.disputed = true;
    disputes.push({ id: 'dp_open', charge: 'ch_old', payment_intent: 'pi_old', currency: 'usd', amount: 500, livemode: false,
        status: 'needs_response' } as Stripe.Dispute);
    await record('charge.dispute.created', 'event_disputed', 'dispute');
    assert.equal(Object.values(memory.user().billingAccount?.retiredWalletReviews ?? {})[0]?.reason, 'disputed');
    disputes[0].status = 'won';
    await record('charge.dispute.closed', 'event_won', 'dispute');
    assert.equal(hasBlockingFinancialReview(memory.user().billingAccount), false);

    charge.amount_refunded = 300;
    refunds[0].status = 'succeeded';
    await record('refund.updated', 'event_confirmed');
    assert.equal(memory.user().billingAccount?.prepaidFundedMicros, 4_000_000);
    assert.equal(memory.user().billingAccount?.prepaidReservedMicros, 4_000_000);
    assert.equal(Object.values(memory.user().billingAccount?.retiredWalletReviews ?? {})[0]?.reason, 'reserved_wallet_value');
    memory.user().billingAccount!.prepaidReservedMicros = 0;
    const recheckAt = new Date(Date.now() + 16 * 60_000);
    assert.deepEqual(await recheckRetiredStripeReversalEvents(db, client, 'live', recheckAt), { checked: 0, failed: 0 });
    assert.deepEqual(await recheckRetiredStripeReversalEvents(db, client, 'test', recheckAt), { checked: 3, failed: 0 });
    assert.equal(memory.user().billingAccount?.prepaidFundedMicros, 2_000_000);
    assert.equal(hasBlockingFinancialReview(memory.user().billingAccount), false);
    assert.deepEqual(await recheckRetiredStripeReversalEvents(db, client, 'test', recheckAt), { checked: 0, failed: 0 });
});

function migratedLifetimeFixture() {
    const { db, memory, stripe } = fixture();
    const current = memory.user(), subscription = current.billingMigration;
    assert.ok(subscription?.state === 'applied' && subscription.sourceKind !== 'lifetime');
    const { destinationPayment: _destination, checkoutUntil: _until, ...retired } = subscription;
    const customer = externalReference(destination, 'customer', 'customer_destination');
    const payment = externalReference(source, 'payment', 'pi_lifetime');
    const offer = { ...plan, planKey: 'lifetime', interval: 'lifetime' as const, price: { currency: 'USD', amountMinor: 25_000 },
        offer: externalReference(destination, 'offer', 'prod_lifetime'),
        allowance: { storageBytes: 0, transcriptionSeconds: 0 } };
    current.billingMigration = { ...retired, sourceKind: 'lifetime', destinationCustomer: customer, destinationOffer: offer,
        sourceLifetimePayment: { payment, chargeId: 'ch_lifetime', amountMinor: 25_000, currency: 'USD' } };
    current.billingEntitlement = { source: 'lifetime', reference: retired.destinationContractId, grantedAt: date };
    current.localBilling = { version: 1, source: 'lifetime', contractId: retired.destinationContractId, state: 'active', customer,
        initialPayment: payment, terms: offer, offer: offer.offer, activatedAt: date, tariffs: offer.tariffs, allowance: offer.allowance };
    const charge = { id: 'ch_lifetime', livemode: false, customer: 'cus_retired', payment_intent: 'pi_lifetime', disputed: false,
        paid: true, status: 'succeeded', currency: 'usd', amount_captured: 25_000, amount_refunded: 0 };
    const refunds: Stripe.Refund[] = [], disputes: Stripe.Dispute[] = [];
    const client = { ...stripe, charges: { retrieve: async (id: string) => ({ ...charge, id }) },
        refunds: { list: async () => ({ data: refunds, has_more: false }) }, disputes: { list: async () => ({ data: disputes, has_more: false }) } } as unknown as typeof stripe;
    const record = (type: Stripe.Event.Type, id: string, object: string, related = 'ch_lifetime') => retainRetiredStripeDelivery(db, client,
        delivery(type, { object, id, charge: related }, id));
    return { db, memory, client, charge, refunds, disputes, record, payment };
}

test('an unrelated charge cannot suspend migrated Lifetime usage and a won source dispute clears only its own hold', async () => {
    const { db, memory, client, charge, disputes, record, payment } = migratedLifetimeFixture();
    await record('refund.created', 're_other_purchase', 'refund', 'ch_other');
    assert.equal(memory.user().billingAccount?.retiredLifetimeReview, undefined);
    charge.disputed = true;
    disputes.push({ id: 'dp_lifetime', charge: charge.id, payment_intent: payment.id, currency: 'usd', amount: 25_000, livemode: false,
        status: 'needs_response' } as Stripe.Dispute);
    await record('charge.dispute.created', 'dp_lifetime', 'dispute');
    assert.equal(memory.user().billingAccount?.retiredLifetimeReview?.reason, 'disputed');
    assert.ok(hasBillingIssue(memory.user(), date));
    assert.equal(memory.user().billingRecovery, undefined);
    assert.deepEqual(memory.user().localBilling?.initialPayment, payment);

    disputes[0].status = 'won';
    const recheckAt = new Date(Date.now() + 16 * 60_000);
    assert.deepEqual(await recheckRetiredStripeReversalEvents(db, client, 'test', recheckAt), { checked: 1, failed: 0 });
    assert.equal(hasBillingIssue(memory.user(), date), null);
    assert.equal(memory.user().billingAccount?.retiredLifetimeReview, undefined);
    assert.equal(memory.user().billingEntitlement?.source, 'lifetime');
});

test('a confirmed refund on migrated Lifetime stays in review on duplicate delivery without modifying ownership or prepaid funds', async () => {
    const { memory, charge, refunds, record, payment } = migratedLifetimeFixture();
    const entitlement = structuredClone(memory.user().billingEntitlement);
    refunds.push({ id: 're_lifetime', charge: charge.id, payment_intent: payment.id, currency: 'usd', amount: 25_000,
        status: 'succeeded' } as Stripe.Refund);
    charge.amount_refunded = 25_000;
    await record('refund.updated', 're_lifetime', 'refund');
    await record('refund.updated', 're_lifetime', 'refund');
    assert.equal(memory.user().billingAccount?.retiredLifetimeReview?.reason, 'refunded');
    assert.equal(memory.user().billingAccount?.revision, 1);
    assert.equal(getPrepaidState(memory.user()).fundedMicros, 0);
    assert.deepEqual(memory.user().billingEntitlement, entitlement);
    assert.deepEqual(memory.user().localBilling?.initialPayment, payment);
});

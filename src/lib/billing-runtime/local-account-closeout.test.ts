import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { retainFinancialSettlement, type FinancialSettlement } from '@/lib/stripe/financial-settlement';
import { getBillingAccount, ledgerKey } from '@/lib/stripe/ledger';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { createTranscriptionReceipt } from '@/lib/stripe/transcription-receipt';
import { retainLocalContractClosure, reconcileLocalContractClosures } from './contract-closures';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { processLocalAccountCloseouts } from './local-account-closeout';
import { closedSubscriptionReview } from './subscription-closure-proof';
import { eraseRecordingsWithBillingProof, repairErasedUsageDelivery } from './erased-usage-delivery';

const scope = { provider: 'dodo', merchantAccount: 'closeout_fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer_closeout');
const payment = externalReference(scope, 'payment', 'payment_base');
const subscription = externalReference(scope, 'subscription', 'subscription_base');
const offer = prepareOfferPublication({ offers: [{ key: 'standard', name: 'Fixture', description: '', features: [], amountMinor: 1000,
    interval: 'month', storageBytes: 1024, weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
bindings: [{ key: 'standard', productId: 'product_closeout' }] }, scope).offers[0];
const remoteOffer = externalReference(scope, 'offer', 'product_closeout');
const before = new Date('2026-09-01T00:00:00Z');
const paidEnd = new Date('2026-10-01T00:00:00Z');
const noProvider = async () => { throw new Error('Unexpected remote mutation'); };
const terminal: SubscriptionSnapshot = { subscription, customer, offer: remoteOffer, status: 'ended', cancelAtPeriodEnd: true,
    terminalForReplacement: true, interval: 'month', nextBillingAt: paidEnd.toISOString() };
const basePayment: PaymentSnapshot = { payment, customer, kind: 'subscription_start', status: 'succeeded', total: offer.price,
    products: [{ offer: remoteOffer, quantity: 1 }], reversals: 'none',
    servicePeriods: [{ subscription, startsAt: before.toISOString(), endsAt: paidEnd.toISOString() }] };

function owner() {
    const user = userFixture({ billingProviderSelection: 'dodo', billingAccount: getBillingAccount({}), localBilling: {
        version: 1, source: 'subscription', contractId: 'owned', state: 'active', customer, offer: remoteOffer, subscription,
        terms: offer, tariffs: offer.tariffs, allowance: offer.allowance, initialPayment: payment, activatedAt: before,
        paidThrough: { start: before, end: paidEnd, payment },
    } });
    delete user.stripeCustomerId;
    return user;
}

test('closed-account proof checks a staged early payment omitted from listed history', async () => {
    const account = owner().localBilling!;
    const renewed = externalReference(scope, 'payment', 'early_captured_renewal');
    const nextEnd = new Date('2026-11-01T00:00:00.000Z');
    const due = new Date('2026-10-04T00:00:00.000Z');
    account.pendingRenewal = { start: paidEnd, end: nextEnd, payment: renewed };
    const total = { currency: 'USD', amountMinor: 1000 };
    let early: PaymentSnapshot = { payment: renewed, customer, status: 'succeeded', kind: 'renewal', total, netMinor: 1000,
        products: [], servicePeriods: [{ subscription, startsAt: paidEnd.toISOString(), endsAt: nextEnd.toISOString() }], reversals: 'none' };
    const base: PaymentSnapshot = { ...early, payment, kind: 'subscription_start',
        servicePeriods: [{ subscription, startsAt: before.toISOString(), endsAt: paidEnd.toISOString() }] };
    let remoteEnd = nextEnd, incompleteHistory = false;
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: noProvider, retrieveCheckout: noProvider, verifyWebhook: noProvider,
        retrievePayment: async ref => ref.id === renewed.id ? early : base,
        paymentHistory: { list: async ({ page = 0 }) => ({ payments: page === 0 ? [payment] : [],
            ...(incompleteHistory ? { nextPage: page + 1 } : {}),
        }) },
        recurring: { cancelAtPeriodEnd: noProvider, retrieve: async () => ({
            subscription, customer, offer: remoteOffer, interval: 'month', status: 'ended', terminalForReplacement: true,
            cancelAtPeriodEnd: false, nextBillingAt: remoteEnd.toISOString(),
        }) },
    };
    assert.equal(await closedSubscriptionReview(adapter, account, due, { allowRefundedLateRenewal: true }), 'renewal_payment_after_closure');
    early = { ...early, reversals: 'full', reversalDetails: [{ reference: externalReference(scope, 'refund', 'full_early_return'),
        status: 'reversed', full: true, amount: total }] };
    assert.equal(await closedSubscriptionReview(adapter, account, due, { allowRefundedLateRenewal: true }), undefined);
    const returned = account.pendingRenewal;
    account.pendingRenewal = { ...returned, adverse: 'refunded' };
    const receiptId = providerPurchaseReceiptId(renewed, 'subscription');
    account.refundedEarlyRenewals = { [receiptId]: returned };
    // A returned charge alone cannot override an advanced provider boundary.
    assert.equal(await closedSubscriptionReview(adapter, account, due), 'renewal_history_unverified');
    remoteEnd = paidEnd;
    assert.equal(await closedSubscriptionReview(adapter, account, due), undefined);

    const fullyReturned = early;
    for (const snapshot of [{ ...fullyReturned, reversals: 'partial' as const },
        { ...fullyReturned, reversals: 'unknown' as const }, { ...fullyReturned, reversalDetails: [] }]) {
        early = snapshot;
        assert.equal(await closedSubscriptionReview(adapter, account, due), 'renewal_payment_after_closure');
    }
    early = { ...fullyReturned, status: 'pending' };
    assert.equal(await closedSubscriptionReview(adapter, account, due), 'renewal_history_unverified');
    early = fullyReturned;
    incompleteHistory = true;
    assert.equal(await closedSubscriptionReview(adapter, account, due), 'renewal_history_unverified');
    incompleteHistory = false;
    account.refundedEarlyRenewals[receiptId] = { ...returned, end: new Date(+nextEnd - 1) };
    assert.equal(await closedSubscriptionReview(adapter, account, due), 'renewal_history_unverified');

    account.refundedEarlyRenewals[receiptId] = returned;
    const retrieve = adapter.recurring!.retrieve;
    adapter.recurring!.retrieve = async () => {
        const snapshot = await retrieve(subscription);
        remoteEnd = nextEnd;
        return snapshot;
    };
    assert.equal(await closedSubscriptionReview(adapter, account, due), 'renewal_history_unverified');
});

test('local closeout defers active users, unresolved checkouts, and accepted usage', async () => {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb(), user = owner();
    memory.collection(Collections.USERS).values.push({ ...user });
    await retainFinancialSettlement(user, db);
    const rows = memory.collection('billing_settlements'), first = new Date(Date.now() + 1000);
    assert.deepEqual(await processLocalAccountCloseouts(db, first), { pending: 0, review: 0, settled: 0, failed: 0 });
    assert.equal(rows.values[0].state, 'pending');
    memory.collection(Collections.USERS).values = [];
    const purchases = memory.collection('billing_provider_purchases');
    purchases.values.push({ subject: user.authSubject, activeSlot: 'slot', status: 'needs_review' });
    const later = new Date(+first + 5 * 60_000);
    assert.equal((await processLocalAccountCloseouts(db, later)).pending, 1);
    assert.equal(rows.values[0].lastError, 'checkout_unresolved');
    purchases.values[0].status = 'paid';
    assert.equal((await processLocalAccountCloseouts(db, new Date(+later + 5 * 60_000))).pending, 1);
    assert.equal(rows.values[0].lastError, 'contract_not_ended');
    const tombstone = memory.collection(Collections.BILLING_DELETED_ACCOUNTS).values[0] as unknown as User;
    tombstone.billingAccount!.localUsage = { periods: {}, audio: {}, uploads: { accepted: { bytes: 1, acceptedPeriodId: 'included' } }, storageHeldMicros: 0 };
    await retainLocalContractClosure(db, subscription, customer);
    let reported: PaymentSnapshot[] = [];
    let remote = terminal;
    let voidConfirmed = false;
    let nextPage: number | undefined;
    const adapter: PaymentProviderAdapter = { scope, startCheckout: noProvider, retrieveCheckout: noProvider, verifyWebhook: noProvider,
        recurring: { retrieve: async () => remote, cancelAtPeriodEnd: noProvider, verifyVoidedRenewal: async () => voidConfirmed },
        paymentHistory: { list: async query => {
            assert.equal(query.status, undefined);
            assert.ok(query.since && query.since < before);
            return { payments: reported.map(entry => entry.payment), nextPage };
        } }, retrievePayment: async ref => reported.find(entry => entry.payment.id === ref.id) ?? noProvider() };
    assert.equal((await reconcileLocalContractClosures(db, adapter)).ended, 1);
    const drainedAt = new Date(+later + 10 * 60_000);
    assert.equal((await processLocalAccountCloseouts(db, drainedAt)).pending, 1);
    assert.equal(rows.values[0].lastError, 'accepted_work_or_refund_unresolved');
    tombstone.billingAccount!.localUsage.uploads = {};
    let checkAt = new Date(+drainedAt + 5 * 60_000);
    const settle = async () => {
        const result = await processLocalAccountCloseouts(db, checkAt, 12, adapter);
        checkAt = new Date(+checkAt + 60 * 60_000);
        return result;
    };
    assert.equal((await settle()).review, 1);
    const attempt: PaymentSnapshot = { ...basePayment, payment: externalReference(scope, 'payment', 'pending_renewal'), subscription,
        kind: 'renewal', status: 'pending', invoiceReference: 'renewal_invoice', servicePeriods: [] };
    reported = [basePayment, attempt];
    assert.equal((await settle()).review, 1);
    reported = [basePayment, { ...attempt, status: 'failed' }];
    assert.equal((await settle()).review, 1);
    assert.equal(rows.values[0].lastError, 'renewal_history_unverified');
    voidConfirmed = true;
    nextPage = 4;
    assert.equal((await settle()).review, 1);
    nextPage = undefined;
    remote = { ...terminal, terminalForReplacement: undefined };
    assert.equal((await settle()).review, 1);
    remote = terminal;
    assert.equal((await settle()).settled, 1);
});

test('erasure acknowledges an already recorded Lifetime purchase and awaits an owned full refund', async () => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb(), user = owner();
    const local = user.localBilling!;
    const target = prepareOfferPublication({ offers: [{ key: 'lifetime', name: 'Lifetime', description: '', features: [],
        amountMinor: 25_000, interval: 'lifetime', storageBytes: 0, weightedSeconds: 0,
        storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
    bindings: [{ key: 'lifetime', productId: 'product_lifetime' }] }, scope).offers[0];
    const lifetimeOffer = externalReference(scope, 'offer', 'product_lifetime');
    const capture = externalReference(scope, 'payment', 'payment_lifetime');
    const terms = { ...target, offer: lifetimeOffer, interval: 'lifetime' as const, conversion: {
        sourceContractId: local.contractId, sourceSubscription: subscription, sourceOffer: remoteOffer,
        quotedCoverageEnd: paidEnd.toISOString(), quotedStorageBytes: 0, quotedStorageMicros: 0,
    } };
    const operationId = 'lifetime-checkout';
    local.lifetimeConversion = { operationId, state: 'paid', payment: capture, terms, paidAt: before };
    await retainFinancialSettlement(user, db);
    await retainLocalContractClosure(db, subscription, customer);
    await applyPurchasedBilling({ purpose: 'lifetime', scope, subject: user.authSubject, receiptId: 'receipt', operationId,
        price: terms.price, terms, offerVersion: terms.catalogVersion, customer, offer: lifetimeOffer, payment: capture }, db);

    let evidence: PaymentSnapshot = {
        payment: capture, customer, kind: 'one_time', status: 'succeeded', total: terms.price, netMinor: terms.price.amountMinor,
        products: [{ offer: lifetimeOffer, quantity: 1 }], servicePeriods: [], reversals: 'none',
        correlation: { operationId, purpose: 'lifetime' },
    };
    const adapter = { scope, recurring: { retrieve: async () => terminal }, paymentHistory: { list: async () => ({ payments: [payment] }) },
        retrievePayment: async (ref: PaymentSnapshot['payment']) => ref.id === payment.id ? basePayment : evidence } as unknown as PaymentProviderAdapter;
    assert.equal((await reconcileLocalContractClosures(db, adapter)).ended, 1);
    const now = new Date(Date.now() + 1000);
    assert.equal((await processLocalAccountCloseouts(db, now, 12, adapter)).review, 1);
    assert.equal(memory.collection('billing_settlements').values[0].lastError, 'lifetime_conversion_payment_unresolved');
    evidence = { ...evidence, reversals: 'full', reversalDetails: [{ reference: externalReference(scope, 'refund', 'exact-full-refund'),
        full: true, status: 'reversed', amount: terms.price }] };
    const wrongCustomer = { ...evidence, customer: externalReference(scope, 'customer', 'someone_else') };
    const later = new Date(+now + 60 * 60_000);
    assert.equal((await processLocalAccountCloseouts(db, later, 12, { ...adapter, retrievePayment: async () => wrongCustomer })).review, 1);
    assert.equal((await processLocalAccountCloseouts(db, new Date(+later + 60 * 60_000), 12, adapter)).settled, 1);
    const tombstone = memory.collection(Collections.BILLING_DELETED_ACCOUNTS).values[0] as unknown as User;
    assert.equal(tombstone.localBilling?.source, 'subscription');
});

test('closeout preserves an unused wallet deposit, then settles on verified refund and reopens on a late dispute', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`local_closeout_${randomUUID().replaceAll('-', '')}`);
    try {
        const user = owner(), users = db.collection<User>(Collections.USERS), tombstones = db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
        const rows = db.collection<FinancialSettlement>('billing_settlements');
        await users.insertOne(user);
        const deposit = externalReference(scope, 'payment', 'payment_deposit');
        const receiptId = providerPurchaseReceiptId(deposit, 'wallet_topup');
        const topup = { purpose: 'wallet_topup' as const, subject: user.authSubject, scope, customer, offer: remoteOffer, payment: deposit,
            receiptId, operationId: 'deposit', offerVersion: 'wallet', price: { currency: 'USD', amountMinor: 500 }, amountMicros: 5_000_000 };
        await applyPurchasedBilling(topup, db);
        await retainFinancialSettlement((await users.findOne({ _id: user._id }))!, db);
        await retainLocalContractClosure(db, subscription, customer);
        await users.deleteOne({ _id: user._id });
        let late: PaymentSnapshot | undefined;
        let remote = terminal;
        const adapter: PaymentProviderAdapter = { scope, startCheckout: noProvider, retrieveCheckout: noProvider, verifyWebhook: noProvider,
            paymentHistory: { list: async () => ({ payments: late ? [payment, late.payment] : [payment] }) },
            retrievePayment: async ref => ref.id === payment.id ? basePayment : late?.payment.id === ref.id ? late : noProvider(),
            recurring: { retrieve: async () => remote, cancelAtPeriodEnd: noProvider } };
        const close = () => processLocalAccountCloseouts(db, new Date(), 12, adapter);
        assert.equal((await reconcileLocalContractClosures(db, adapter)).ended, 1);
        await applyPurchasedBilling(topup, db);
        assert.equal((await close()).review, 1);
        assert.equal((await rows.findOne({ _id: user.authSubject }))?.lastError, 'unused_wallet_principal');
        const saved = await tombstones.findOne({ _id: user._id });
        assert.equal(saved?.billingAccount?.prepaidFundedMicros, 5_000_000);
        assert.equal(saved?.email, undefined);

        const refund = externalReference(scope, 'refund', 'refund_deposit');
        const snapshot: PaymentSnapshot = { payment: deposit, customer, status: 'succeeded', kind: 'one_time', products: [], servicePeriods: [],
            total: { currency: 'USD', amountMinor: 550 }, netMinor: 500, reversals: 'full',
            reversalDetails: [{ reference: refund, status: 'reversed', full: true, amount: { currency: 'USD', amountMinor: 500 } }] };
        await applyLocalPaymentChange(db, adapter, { ...snapshot, customer: externalReference(scope, 'customer', 'other_customer') }, receiptId);
        assert.equal((await tombstones.findOne({ _id: user._id }))?.billingAccount?.prepaidFundedMicros, 5_000_000);
        await applyLocalPaymentChange(db, adapter, snapshot, receiptId);
        const finalized = await Promise.all([close(), close()]);
        assert.equal(finalized.reduce((total, run) => total + run.settled, 0), 1);
        const settled = await rows.findOne({ _id: user.authSubject });
        assert.deepEqual(settled?.localCloseout, { ledgerRevision: 2, fundedMicros: 0, spentMicros: 0 });
        await applyLocalPaymentChange(db, adapter, snapshot, receiptId);
        assert.equal((await rows.findOne({ _id: user.authSubject }))?.revision, settled?.revision);

        late = { payment: externalReference(scope, 'payment', 'paid_at_closure'), customer, status: 'succeeded', kind: 'renewal',
            total: { currency: 'USD', amountMinor: 1100 }, netMinor: 1000, products: [], reversals: 'none',
            servicePeriods: [{ subscription, startsAt: paidEnd.toISOString(), endsAt: '2026-11-01T00:00:00Z' }] };
        remote = { ...terminal, nextBillingAt: late.servicePeriods[0].endsAt };
        await applyLocalPaymentChange(db, adapter, late, 'never-applied');
        assert.equal((await close()).review, 1);
        assert.equal((await rows.findOne({ _id: user.authSubject }))?.lastError, 'renewal_payment_after_closure');
        assert.equal((await tombstones.findOne({ _id: user._id }))?.localBilling?.paidThrough?.end.valueOf(), +paidEnd);
        late = { ...late, reversals: 'full', reversalDetails: [{ reference: externalReference(scope, 'refund', 'refund_late_coverage'),
            status: 'reversed', full: true, amount: { currency: 'USD', amountMinor: 1000 } }] };
        await applyLocalPaymentChange(db, adapter, late, 'never-applied');
        assert.equal((await close()).settled, 1);

        const dispute = externalReference(scope, 'dispute', 'dispute_after_closeout');
        await applyLocalPaymentChange(db, adapter, { ...snapshot, payment, kind: 'subscription_start', reversals: 'disputed',
            reversalDetails: [{ reference: dispute, status: 'pending' }] }, 'base-receipt');
        assert.equal((await close()).review, 1);
        const reopened = await rows.findOne({ _id: user.authSubject });
        assert.equal(reopened?.lastError, 'outstanding_payment_review');
        assert.equal(reopened?.localCloseout, undefined);
        assert.equal(await users.findOne({ _id: user._id }), null);
    } finally { await db.dropDatabase(); await client.close(); }
});

test('a delivered transcript settles once from its financial outbox after erasure removes the recording', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`erased_audio_${randomUUID().replaceAll('-', '')}`);
    try {
        const user = owner(), users = db.collection<User>(Collections.USERS);
        const closed = db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
        const now = new Date(), local = user.localBilling!;
        local.activatedAt = new Date(+now - 86_400_000);
        local.paidThrough = { start: local.activatedAt, end: new Date(+now + 86_400_000), payment };
        local.allowance = { ...local.allowance, transcriptionSeconds: 0 };
        user.billingSettings.allowOverage = true;
        user.storageUsed = 0;
        await users.insertOne(user);
        const deposit = externalReference(scope, 'payment', 'audio_deposit');
        await applyPurchasedBilling({ purpose: 'wallet_topup', subject: user.authSubject, scope, customer, offer: remoteOffer, payment: deposit,
            receiptId: providerPurchaseReceiptId(deposit, 'wallet_topup'), operationId: 'deposit', offerVersion: 'wallet',
            price: { currency: 'USD', amountMinor: 500 }, amountMicros: 5_000_000 }, db);
        const receipt = await createTranscriptionReceipt(user, 'recording', 'attempt', 'gemini', 'gemini-3.5-transcribe', 15, 1024, db);
        assert.ok(receipt.localUsage && receipt.retailMicros! > 0);
        await db.collection(Collections.RECORDINGS).insertOne({ _id: new ObjectId(), authSubject: user.authSubject,
            transcriptionReceipt: { ...receipt, readyAt: new Date() }, transcript: 'synthetic text that may not be retained' });
        assert.deepEqual(await eraseRecordingsWithBillingProof(db, user.authSubject), { deletedCount: 1, complete: true });
        assert.deepEqual(await eraseRecordingsWithBillingProof(db, user.authSubject), { deletedCount: 0, complete: true });
        const held = (await users.findOne({ _id: user._id }))!;
        assert.equal(held.billingAccount?.prepaidReservedMicros, receipt.retailMicros);
        await retainFinancialSettlement(held, db);
        await users.deleteOne({ _id: user._id });
        const outbox = await db.collection('billing_local_erased_audio').find({ subject: user.authSubject }).toArray();
        assert.equal(outbox.length, 1);
        assert.equal(JSON.stringify(outbox).includes('synthetic text'), false);
        const work = await Promise.all([repairErasedUsageDelivery(db), repairErasedUsageDelivery(db)]);
        assert.equal(work.reduce((total, run) => total + run.settled, 0), 1);
        const account = (await closed.findOne({ _id: user._id }))?.billingAccount;
        assert.equal(account?.prepaidReservedMicros, 0);
        assert.equal(account?.prepaidSpentMicros, receipt.retailMicros);
        assert.equal(account?.receipts[ledgerKey(receipt.id)].chargedMicros, receipt.retailMicros);
        assert.deepEqual(await repairErasedUsageDelivery(db), { settled: 0, failed: 0 });
        assert.equal(await users.findOne({ _id: user._id }), null);
    } finally { await db.dropDatabase(); await client.close(); }
});

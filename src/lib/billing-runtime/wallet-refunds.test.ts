import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { MongoClient, type Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { externalReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot, type ProviderScope } from '@/lib/billing/providers/contract';
import { providerPurchaseReceiptId } from '@/lib/billing/purchases';
import { settleWalletReservation } from '@/lib/billing/retail-wallet';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { getBillingAccount, getPrepaidState, ledgerKey, mutateBillingAccount } from '@/lib/stripe/ledger';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { financialAccountSnapshot } from '@/lib/stripe/financial-settlement';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { BILLING_WALLET_ARCHIVE, compactSettledWalletHistory, readArchivedWalletFunding } from './account-ledger';
import { readUsageStatement } from './usage-statement';
import {
    previewWalletRefund, readWalletRefund, reconcilePendingWalletRefunds, reconcileWalletRefund, releaseUnsubmittedWalletRefund, startWalletRefund,
} from './wallet-refunds';

const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'fixture_business' } as const;
const payment = externalReference(scope, 'payment', 'pay_topup'), customer = externalReference(scope, 'customer', 'cus_fixture');
const refund = externalReference(scope, 'refund', 'ref_fixture');
const receiptId = providerPurchaseReceiptId(payment, 'wallet_topup'), lotKey = ledgerKey(receiptId);
const now = new Date('2026-11-18T20:00:00Z');
const input = { subject: 'owner', payment, operationId: '757b36b3-8661-43f6-8af0-2f1e07f54c42', grossMinor: 550 };
const offer = prepareOfferPublication({
    offers: [{ key: 'standard', name: 'Fixture', description: '', features: [], amountMinor: 1000, interval: 'month',
        storageBytes: 1024, weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
    bindings: [{ key: 'standard', productId: 'prod_fixture' }],
}, scope).offers[0];

function sourceUser(ownerScope: ProviderScope = scope) {
    const owned = externalReference(ownerScope, 'payment', payment.id);
    const depositReceiptId = providerPurchaseReceiptId(owned, 'wallet_topup');
    const billingAccount = getBillingAccount({});
    billingAccount.prepaidFundedMicros = 11_000_000;
    billingAccount.prepaidReservedMicros = 3_000_000;
    billingAccount.fundingLots[ledgerKey(depositReceiptId)] = { id: depositReceiptId, source: 'dodo', reference: owned.id, kind: 'prepaid', amountMicros: 5_000_000,
        creditedMicros: 0, createdAt: now };
    billingAccount.fundingLots.other = { id: 'other_receipt', source: 'dodo', reference: 'pay_other', kind: 'prepaid', amountMicros: 6_000_000,
        creditedMicros: 0, createdAt: now };
    const product = externalReference(ownerScope, 'offer', 'prod_fixture');
    const user = userFixture({ billingProviderSelection: 'dodo', billingAccount, localBilling: {
        version: 1, contractId: 'base', source: 'subscription', state: 'active', customer: externalReference(ownerScope, 'customer', customer.id), offer: product,
        terms: offer, tariffs: offer.tariffs, allowance: offer.allowance, initialPayment: externalReference(ownerScope, 'payment', 'pay_initial'), activatedAt: now,
    } });
    delete user.stripeCustomerId;
    return user;
}

function fixture(db?: Db, ownerScope: ProviderScope = scope) {
    const memory = new MemoryBillingDatabase();
    if (!db) memory.collection(Collections.USERS).values = [sourceUser(ownerScope) as unknown as Record<string, unknown>];
    const database = db ?? memory.asDb();
    const snapshot: PaymentSnapshot = {
        payment: externalReference(ownerScope, 'payment', payment.id), customer: externalReference(ownerScope, 'customer', customer.id),
        status: 'succeeded', kind: 'one_time', correlation: { operationId: 'topup_request', purpose: 'wallet_topup' },
        reversals: 'none', total: { amountMinor: 550, currency: 'USD' }, netMinor: 500,
        products: [], servicePeriods: [],
    };
    type Refund = Awaited<ReturnType<NonNullable<PaymentProviderAdapter['refunds']>['retrieve']>>;
    const remote: Refund = { refund: externalReference(ownerScope, 'refund', refund.id), payment: snapshot.payment, customer: snapshot.customer,
        operationId: input.operationId, full: true, status: 'pending', amount: { amountMinor: 550, currency: 'USD' } };
    const controls = { sent: 0, onSend: async () => {} };
    const unavailable = async () => { throw new Error('Unexpected provider method'); };
    const adapter: PaymentProviderAdapter = { scope: ownerScope, startCheckout: unavailable, retrieveCheckout: unavailable, verifyWebhook: unavailable,
        retrievePayment: async () => structuredClone(snapshot), refunds: {
            createFull: async request => {
                assert.deepEqual(request, { payment: snapshot.payment, customer: snapshot.customer, operationId: input.operationId });
                controls.sent++;
                await controls.onSend();
                return remote.refund;
            },
            retrieve: async () => structuredClone(remote),
        } };
    const user = async () => (await database.collection<User>(Collections.USERS).findOne({ authSubject: input.subject }))!;
    return { memory, db: database, user, adapter, controls, snapshot, remote };
}

test('settled wallet archives conserve principal across refund and payment replay, statements and erased reversals',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_wallet_archival_${randomUUID().replaceAll('-', '')}`);
    try {
        const subject = input.subject, users = db.collection<User>(Collections.USERS);
        const erased = db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
        const old = new Date(Date.now() - 2 * 3_600_000), initial = sourceUser();
        initial.billingAccount!.prepaidReservedMicros = 0;
        initial.billingAccount!.fundingLots[lotKey].createdAt = old;
        initial.billingAccount!.fundingLots.other.source = 'stripe';
        await users.insertOne(initial);
        const { adapter, controls, snapshot, remote, user } = fixture(db);
        const spentPayment = externalReference(scope, 'payment', 'pay_spent_archive');
        const spentReceipt = providerPurchaseReceiptId(spentPayment, 'wallet_topup'), spentKey = ledgerKey(spentReceipt);
        const proof = { purpose: 'wallet_topup' as const, scope, subject, operationId: 'spent-wallet', receiptId: spentReceipt,
            offerVersion: 'fixture', offer: initial.localBilling!.offer, customer, payment: spentPayment,
            price: { currency: 'USD', amountMinor: 500 }, amountMicros: 5_000_000 };
        await applyPurchasedBilling(proof, db);
        assert.equal((await startWalletRefund(db, adapter, input, old)).state, 'submitted');
        await mutateBillingAccount(subject, account => {
            account.fundingLots[spentKey].createdAt = old;
            account.prepaidReservedMicros += 11_000_000;
            settleWalletReservation(account, account.fundingLots, 11_000_000, 11_000_000);
        }, db);
        const stale = await user();
        remote.status = 'reversed';
        snapshot.reversals = 'full';
        snapshot.reversalDetails = [{ reference: refund, status: 'reversed', full: true, amount: { amountMinor: 500, currency: 'USD' } }];
        assert.equal((await reconcileWalletRefund(db, adapter, subject, old))?.state, 'refunded');
        const before = await readUsageStatement(db, await user(), undefined, 1);
        assert.ok(before.nextCursor);
        const tailBefore = await readUsageStatement(db, await user(), before.nextCursor, 10);
        await Promise.all([mutateBillingAccount(subject, () => {}, db), mutateBillingAccount(subject, () => {}, db)]);
        await mutateBillingAccount(subject, () => {}, db);
        const archivedOwner = await user();
        assert.deepEqual(Object.keys(archivedOwner.billingAccount!.fundingLots), ['other']);
        assert.equal(Object.keys(archivedOwner.billingAccount!.walletRefundReceipts ?? {}).length, 0);
        assert.deepEqual(getPrepaidState(archivedOwner), { fundedMicros: 11_000_000, spentMicros: 11_000_000, reservedMicros: 0, availableMicros: 0 });
        assert.equal(await db.collection(BILLING_WALLET_ARCHIVE).countDocuments({ authSubject: subject }), 3);
        assert.deepEqual((await readUsageStatement(db, archivedOwner, undefined, 1)).entries, before.entries);
        assert.deepEqual((await readUsageStatement(db, archivedOwner, before.nextCursor, 10)).entries, tailBefore.entries);
        assert.equal([...before.entries, ...tailBefore.entries].filter(entry => entry.kind === 'wallet_refunded').length, 1);
        assert.ok([...before.entries, ...tailBefore.entries].every(entry => entry.kind !== 'wallet_funded' || !entry.otherReversedMicros));
        assert.equal((await startWalletRefund(db, adapter, input, old)).state, 'refunded');
        assert.equal((await readWalletRefund(db, input))?.state, 'refunded');
        assert.equal(controls.sent, 1);
        await applyPurchasedBilling(proof, db);
        await applyLocalPaymentChange(db, adapter, snapshot, receiptId, old);
        assert.deepEqual(getPrepaidState(await user()), getPrepaidState(archivedOwner));

        await erased.insertOne(financialAccountSnapshot(await user()) as User);
        await users.deleteOne({ _id: initial._id });
        await applyPurchasedBilling(proof, db);
        assert.equal((await readWalletRefund(db, input))?.state, 'refunded');
        const reversal = externalReference(scope, 'refund', 'ref_after_archive');
        const spentReversal: PaymentSnapshot = { ...snapshot, payment: spentPayment, reversals: 'partial', netMinor: 500,
            reversalDetails: [{ reference: reversal, status: 'reversed', amount: { amountMinor: 100, currency: 'USD' } }] };
        await applyLocalPaymentChange(db, adapter, spentReversal, spentReceipt, new Date());
        await applyLocalPaymentChange(db, adapter, spentReversal, spentReceipt, new Date());
        const after = (await erased.findOne({ _id: initial._id }))!;
        assert.deepEqual(after.localBilling?.reversalReviews?.[spentKey], { payment: spentPayment, reason: 'consumed_wallet_value', debtMicros: 1_000_000 });
        assert.deepEqual(getPrepaidState(after), getPrepaidState(archivedOwner));
        assert.equal(await users.countDocuments(), 0);

        const archivedSpent = await readArchivedWalletFunding(db, spentKey, subject);
        assert.deepEqual(archivedSpent?.data.reversalReceipts, [reversal.id]);
        // An archived copy staged by a losing old account CAS cannot replace the later reversal proof.
        await compactSettledWalletHistory(getBillingAccount(stale), stale, db);
        assert.deepEqual(await readArchivedWalletFunding(db, spentKey, subject), archivedSpent);
    } finally { await db.dropDatabase(); await client.close(); }
});

test('wallet compaction caps each pass and preserves spendable and imported principal',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`vt_wallet_batch_${randomUUID().replaceAll('-', '')}`);
    try {
        const owner = sourceUser(), account = owner.billingAccount!, at = new Date(Date.now() - 2 * 3_600_000);
        account.fundingLots = {};
        const amount = 5_000_000, count = 130;
        for (let i = 0; i <= count; i++) {
            const ref = externalReference(scope, 'payment', `fixture_batch_${i}`), id = providerPurchaseReceiptId(ref, 'wallet_topup');
            account.fundingLots[ledgerKey(id)] = { id, source: scope.provider, reference: ref.id, kind: 'prepaid', amountMicros: amount,
                spentMicros: i < count ? amount : 0, creditedMicros: 0, createdAt: at };
        }
        account.fundingLots.legacy = { id: 'legacy-grant', source: 'stripe', reference: 'fixture_grant', kind: 'prepaid',
            amountMicros: amount, spentMicros: amount, creditedMicros: 0, createdAt: at };
        account.prepaidFundedMicros = amount * (count + 2);
        account.prepaidSpentMicros = amount * (count + 1);
        account.prepaidReservedMicros = 0;
        const users = db.collection<User>(Collections.USERS), archives = db.collection(BILLING_WALLET_ARCHIVE);
        await users.insertOne(owner);
        for (const expected of [64, 128, 130]) {
            await mutateBillingAccount(owner.authSubject, () => {}, db);
            const saved = (await users.findOne({ _id: owner._id }))!;
            assert.equal(await archives.countDocuments({ authSubject: owner.authSubject }), expected);
            assert.equal(Object.keys(saved.billingAccount!.fundingLots).length, count + 2 - expected);
            assert.deepEqual(getPrepaidState(saved), getPrepaidState(owner));
        }
        await mutateBillingAccount(owner.authSubject, ledger => {
            ledger.prepaidReservedMicros += 1_000_000;
            settleWalletReservation(ledger, ledger.fundingLots, 1_000_000, 1_000_000);
        }, db);
        assert.equal(getPrepaidState((await users.findOne({ _id: owner._id }))!).availableMicros, 4_000_000);
        assert.equal(await archives.countDocuments({ authSubject: owner.authSubject }), 130);
    } finally { await db.dropDatabase(); await client.close(); }
});

test('a confirmed full Dodo refund holds original principal before sending and preserves funded accepted work', async () => {
    const { db, user, adapter, controls, snapshot, remote } = fixture();
    controls.onSend = async () => {
        assert.equal((await user()).billingAccount?.walletRefund?.state, 'submitting');
        assert.deepEqual(getPrepaidState(await user()), { fundedMicros: 11_000_000, spentMicros: 0, reservedMicros: 8_000_000, availableMicros: 3_000_000 });
        await mutateBillingAccount(input.subject, account => settleWalletReservation(account, account.fundingLots, 3_000_000, 3_000_000), db);
        assert.equal((await user()).billingAccount?.fundingLots[lotKey].spentMicros, undefined);
    };
    assert.deepEqual(await previewWalletRefund(db, adapter, input.subject, payment), { principalMicros: 5_000_000, grossMinor: 550, currency: 'USD' });
    assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'submitted');
    assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'submitted');
    assert.equal(controls.sent, 1);
    assert.equal((await reconcileWalletRefund(db, adapter, input.subject, now))?.state, 'submitted');
    remote.status = 'reversed';
    snapshot.reversals = 'full';
    snapshot.reversalDetails = [{ reference: refund, status: 'reversed', amount: { currency: 'USD', amountMinor: 500 } }];
    await applyLocalPaymentChange(db, adapter, snapshot, receiptId, now);
    await applyLocalPaymentChange(db, adapter, snapshot, receiptId, now);
    assert.equal((await readWalletRefund(db, input))?.state, 'refunded');
    assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'refunded');
    assert.equal(controls.sent, 1);
    const ending = await user();
    assert.equal(ending.billingAccount?.fundingLots.other.spentMicros, 3_000_000);
    assert.deepEqual(ending.billingAccount?.fundingLots[lotKey].reversalReceipts, [refund.id]);
    assert.deepEqual(getPrepaidState(ending), { fundedMicros: 6_000_000, spentMicros: 3_000_000, reservedMicros: 0, availableMicros: 3_000_000 });
    assert.equal(ending.localBilling?.state, 'active');
});

test('a lost refund response retains the hold and discovers only the exact owned refund before releasing it', async () => {
    const { db, user, adapter, controls, remote } = fixture();
    controls.onSend = async () => { throw new Error('Lost the refund response'); };
    assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'submitting');
    await assert.rejects(releaseUnsubmittedWalletRefund(db, input), /known not to have been submitted/);
    assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'submitting');
    assert.equal(controls.sent, 1);
    const fewMinutesLater = new Date(now.getTime() + 6 * 60_000);
    adapter.refunds!.listForPayment = async candidate => {
        assert.deepEqual(candidate.payment, payment);
        assert.deepEqual(candidate.customer, customer);
        return [refund];
    };
    remote.status = 'cleared';
    remote.operationId = 'other_operation';
    assert.deepEqual(await reconcilePendingWalletRefunds(db, adapter, undefined, fewMinutesLater), { checked: 1, failed: 0 });
    assert.equal(getPrepaidState(await user()).reservedMicros, 8_000_000);
    remote.operationId = input.operationId;
    remote.status = 'reversed';
    remote.amount!.amountMinor = 549;
    assert.equal((await reconcileWalletRefund(db, adapter, input.subject, now))?.state, 'submitted');
    assert.equal(getPrepaidState(await user()).reservedMicros, 8_000_000);
    remote.status = 'cleared';
    assert.equal((await reconcileWalletRefund(db, adapter, input.subject, now))?.state, 'failed');
    assert.equal(getPrepaidState(await user()).reservedMicros, 3_000_000);
    assert.equal(getPrepaidState(await user()).availableMicros, 8_000_000);
});

test('refund approval rejects unavailable principal, changed gross amount, and mismatched payment ownership', async () => {
    const { db, user, adapter, controls, snapshot } = fixture();
    await assert.rejects(startWalletRefund(db, adapter, { ...input, grossMinor: 500 }, now), /payment amount changed/);
    snapshot.customer = externalReference(scope, 'customer', 'cus_different');
    await assert.rejects(startWalletRefund(db, adapter, input, now), /could not be verified/);
    snapshot.customer = customer;
    await mutateBillingAccount(input.subject, account => { account.fundingLots[lotKey].spentMicros = 1; account.prepaidSpentMicros = 1; }, db);
    await assert.rejects(startWalletRefund(db, adapter, input, now), /whole unspent wallet deposit/);
    assert.equal(controls.sent, 0);
    assert.equal((await user()).billingAccount?.walletRefund, undefined);
});

test('a provider read failure defers the refund check without making the held wallet value available', async () => {
    const { db, user, adapter, remote } = fixture();
    await startWalletRefund(db, adapter, input, now);
    const retrievePayment = adapter.retrievePayment;
    adapter.retrievePayment = async () => { throw new Error('Provider temporarily unavailable'); };
    const firstCheck = new Date(now.getTime() + 6 * 60_000);
    assert.deepEqual(await reconcilePendingWalletRefunds(db, adapter, undefined, firstCheck), { checked: 1, failed: 1 });
    assert.deepEqual(await reconcilePendingWalletRefunds(db, adapter, undefined, firstCheck), { checked: 0, failed: 0 });
    assert.equal(getPrepaidState(await user()).reservedMicros, 8_000_000);
    adapter.retrievePayment = retrievePayment;
    remote.status = 'reversed';
    assert.deepEqual(await reconcilePendingWalletRefunds(db, adapter, undefined, new Date(firstCheck.getTime() + 5 * 60_000)), { checked: 1, failed: 0 });
    assert.equal((await readWalletRefund(db, input))?.state, 'refunded');
});

test('a documented preflight refusal can release a refund hold without treating an uncertain POST as failed', async () => {
    const { db, adapter, user, controls } = fixture();
    controls.onSend = async () => { throw new PaymentProviderError('preflight_failed', 'The test transport did not submit.'); };
    assert.equal((await startWalletRefund(db, adapter, input, now))?.state, 'failed');
    assert.equal((await startWalletRefund(db, adapter, input, now))?.state, 'failed');
    assert.equal(controls.sent, 1);
    assert.equal(getPrepaidState(await user()).reservedMicros, 3_000_000);
});

test('an erased live wallet can be returned by an approved operator and reconciled through a read-only adapter', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`wallet_return_${randomUUID().replaceAll('-', '')}`);
    try {
        const live = { ...scope, environment: 'live' } as const;
        const archived = financialAccountSnapshot(sourceUser(live));
        const owners = db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS);
        await owners.insertOne(archived as User);
        const { adapter, controls, remote, snapshot } = fixture(db, live);
        const readOnly: PaymentProviderAdapter = { ...adapter, refunds: { retrieve: adapter.refunds!.retrieve } };
        const request = { ...input, payment: snapshot.payment };
        assert.deepEqual(await previewWalletRefund(db, readOnly, request.subject, request.payment), { principalMicros: 5_000_000, grossMinor: 550, currency: 'USD' });
        await assert.rejects(startWalletRefund(db, readOnly, request, now), /New wallet refunds are unavailable/);
        assert.equal((await owners.findOne({ _id: archived._id }))?.billingAccount?.walletRefund, undefined);
        assert.equal((await startWalletRefund(db, adapter, request, now))?.state, 'submitted');
        remote.status = 'reversed';
        const result = await reconcilePendingWalletRefunds(db, readOnly, undefined, new Date(+now + 6 * 60_000));
        assert.deepEqual(result, { checked: 1, failed: 0 });
        assert.equal((await readWalletRefund(db, request))?.state, 'refunded');
        assert.equal(getPrepaidState((await owners.findOne({ _id: archived._id }))!).fundedMicros, 6_000_000);
        assert.equal(await db.collection(Collections.USERS).countDocuments(), 0);
        assert.equal(controls.sent, 1);
    } finally { await db.dropDatabase(); await client.close(); }
});

test('the refund claim survives Mongo worker restart and later callback after account erasure', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`wallet_refund_${randomUUID().replaceAll('-', '')}`);
    try {
        await db.collection<User>(Collections.USERS).insertOne(sourceUser());
        const { user, adapter, controls, remote } = fixture(db);
        assert.equal((await startWalletRefund(db, adapter, input, now)).state, 'submitted');
        const archived = financialAccountSnapshot(await user());
        await db.collection(Collections.BILLING_DELETED_ACCOUNTS).insertOne(archived);
        await db.collection(Collections.USERS).deleteOne({ authSubject: input.subject });
        remote.status = 'reversed';
        const second = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
        try {
            assert.deepEqual(await reconcilePendingWalletRefunds(second.db(db.databaseName), adapter, undefined, new Date(now.getTime() + 6 * 60_000)), { checked: 1, failed: 0 });
            assert.equal((await readWalletRefund(second.db(db.databaseName), input))?.state, 'refunded');
        } finally { await second.close(); }
        assert.equal(controls.sent, 1);
    } finally { await db.dropDatabase(); await client.close(); }
});

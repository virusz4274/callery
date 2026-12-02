import assert from 'node:assert/strict';
import test from 'node:test';
import { MICROS_PER_CENT } from '@/lib/billing/catalog';
import { ensureLocalPeriod, reserveLocalAudio } from '@/lib/billing/local-usage';
import { assertPostpaidAdmission, createPostpaidUsage, updatePostpaidUsage } from '@/lib/billing/postpaid-usage';
import { externalReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { buildPreflightExecutionLimits } from '@/lib/transcription/ai-work-plan';
import { CURRENT_AI_PLANNER_VERSION } from '@/lib/transcription/processing-policy';
import { AI_PROMPT_VERSION } from '@/services/ai/prompts';
import { contractFixture, fixtureUsageTariffs, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { getBillingAccount, mutateBillingAccount } from './account-ledger';
import { withBillingLease } from './account-lock';
import { retainFinancialSettlement } from './local-account-closeout';
import { settleCanonicalLocalTranscription } from './local-audio-settlement';
import { reconcilePostpaidPayment, retryPostpaidCollection, schedulePostpaidCancellation, sweepPostpaidCollections } from './postpaid-collections';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const offer = externalReference(scope, 'offer', 'plan');
const authorization = externalReference(scope, 'authorization', 'mandate');
const deposit = externalReference(scope, 'payment', 'initial');
const February = new Date('2026-02-28T18:00:00Z');
const March = new Date('2026-03-31T18:00:00Z');
const January = new Date('2026-01-31T18:00:00Z');
const inside = new Date('2026-02-10T18:00:00Z');
const later = (at: Date) => new Date(+at + 120_000);
const micros = (minor: number) => minor * MICROS_PER_CENT;

async function fixture({ baseMinor = 1_000, usageMinor = 0, erased = false, canceled = false } = {}) {
    const db = new MemoryBillingDatabase();
    const ledger = getBillingAccount({});
    const state = createPostpaidUsage({ contractId: 'contract', customer, offer, authorization, purchaseOperationId: 'setup', baseMinor,
        cycle: { start: January, end: February } });
    ledger.postpaidUsage = state;
    updatePostpaidUsage(state, { accrue: micros(usageMinor), at: inside });
    const baseline = contractFixture();
    const localBilling = contractFixture({ contractId: 'contract', customer, offer, subscription: undefined,
        source: baseMinor ? 'subscription' : 'lifetime', initialPayment: deposit, activatedAt: January, cancelAtPeriodEnd: canceled,
        paidThrough: baseMinor ? { start: January, end: February, payment: deposit } : undefined,
        ...(baseMinor ? {} : { lifetimeUsageOffer: offer }),
        terms: { ...baseline.terms, postpaid: true, price: { currency: 'USD', amountMinor: baseMinor || 30_000 }, interval: baseMinor ? 'month' : 'lifetime' } });
    const collection = erased ? 'billing_deleted_accounts' : 'users';
    await db.collection(collection).insertOne({ ...userFixture({ authSubject: 'owner', localBilling, billingAccount: ledger }) });
    const submissions: { amountMinor: number; operationId: string }[] = [], revoked: string[] = [];
    const payments = new Map<string, PaymentSnapshot>();
    let submission = 'succeeded';
    const unexpected = async (): Promise<never> => { throw new Error('Unexpected provider method'); };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpected, retrieveCheckout: unexpected, verifyWebhook: unexpected,
        retrievePayment: async ref => payments.get(ref.id)!,
        postpaid: {
            verifyOffer: unexpected, startCheckout: unexpected, listAuthorizations: unexpected,
            retrieveAuthorization: async () => ({ status: 'ready', authorization, customer, offer, operationId: 'setup', hasPaymentMethod: true }),
            listPayments: async input => ({ payments: [...payments.values()].filter(payment => payment.postpaidCorrelation?.operationId === input.operationId)
                .map(payment => payment.payment) }),
            charge: async input => {
                const { amountMinor } = input.amount;
                assert.deepEqual(input.authorization, authorization);
                assert.deepEqual(input.customer, customer);
                assert.deepEqual(input.offer, offer);
                assert.equal(input.purchaseOperationId, 'setup');
                assert.equal((await read()).billingAccount?.postpaidUsage?.pending?.operationId, input.operationId);
                submissions.push({ operationId: input.operationId, amountMinor });
                const payment = externalReference(scope, 'payment', `charge-${submissions.length}`);
                payments.set(payment.id, { payment, customer, authorization, kind: 'on_demand', status: submission === 'failed' ? 'failed' : 'succeeded',
                    postpaidCorrelation: { operationId: input.operationId, purpose: 'charge' }, taxMinor: 40, netMinor: amountMinor,
                    total: { currency: 'USD', amountMinor: amountMinor + 40 }, products: [], servicePeriods: [], reversals: 'none',
                    ...(submission === 'failed' ? { postpaidRetryable: true, postpaidChargeNoContinuation: true } : {}) });
                if (submission === 'lost') throw new PaymentProviderError('uncertain', 'Lost response');
                return payment;
            },
            revokeAuthorization: async ref => { revoked.push(ref.id); },
        },
    };
    const read = async () => {
        const row = await db.collection(collection).findOne({ authSubject: 'owner' });
        assert.ok(row);
        return row as unknown as ReturnType<typeof userFixture>;
    };
    const run = (at: Date, enabled = true) => sweepPostpaidCollections(db.asDb(), adapter, enabled, at, erased);
    return { db, ledger, run, read, adapter, submissions, payments, revoked, mode: (value: string) => { submission = value; } };
}

test('a $3 usage balance waits and becomes part of one $13 renewal', async () => {
    const f = await fixture({ usageMinor: 300 });
    await f.run(inside);
    assert.equal(f.submissions.length, 0);
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_300]);
    const [receipt] = Object.values((await f.read()).billingAccount!.postpaidUsage!.receipts!);
    assert.deepEqual([receipt.kind, receipt.baseMinor, receipt.usageMinor], ['renewal', 1_000, 300]);
});

test('a $5 threshold collection leaves $3 on the next $13 bill and one contiguous paid period', async () => {
    const f = await fixture({ usageMinor: 800 });
    await Promise.all([f.run(inside), f.run(inside)]);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [500]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(300));
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [500, 1_300]);
    const updated = await f.read();
    assert.deepEqual(updated.localBilling!.paidThrough, { start: February, end: March, payment: f.payments.get('charge-2')!.payment });
    assert.equal(updated.billingAccount!.postpaidUsage!.outstandingMicros, 0);
    assert.deepEqual(Object.values(updated.billingAccount!.postpaidUsage!.receipts!).map(row => [row.kind, row.baseMinor, row.usageMinor]),
        [['threshold', 0, 500], ['renewal', 1_000, 300]]);
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, f.payments.get('charge-2')!, later(February));
    assert.equal(Object.keys((await f.read()).billingAccount!.postpaidUsage!.receipts!).length, 2);
});

test('$12 of delivered usage permits two $5 charges and one $12 base-and-remainder renewal', async () => {
    const f = await fixture({ usageMinor: 1_200 });
    await f.run(inside);
    await f.run(later(inside));
    await f.run(later(later(inside)));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [500, 500]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(200));
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [500, 500, 1_200]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('a due renewal includes all unclaimed usage and late or missed evidence never repeats an uncertain POST', async () => {
    const f = await fixture({ usageMinor: 800 });
    f.mode('lost');
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_800]);
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);
    await f.run(later(February), false);
    assert.equal(f.submissions.length, 1);
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +March);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.pending, undefined);
});

test('a renewal payment racing with erasure is preserved without advancing archived coverage', async () => {
    const f = await fixture({ usageMinor: 300 });
    f.mode('lost');
    await f.run(February);
    const accounts = f.db.collection('users');
    const update = accounts.updateOne.bind(accounts);
    let transferred = false;
    accounts.updateOne = async (filter, mutation, options) => {
        if (!transferred && filter['billingAccount.revision'] !== undefined) {
            transferred = true;
            await retainFinancialSettlement(await f.read(), f.db.asDb());
            accounts.values.length = 0;
        }
        return update(filter, mutation, options);
    };

    const payment = f.payments.get('charge-1')!;
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, payment, later(February));
    assert.equal(transferred, true);
    const archive = await f.db.collection('billing_deleted_accounts').findOne({ authSubject: 'owner' }) as unknown as Awaited<ReturnType<typeof f.read>>;
    assert.equal(+archive.localBilling!.paidThrough!.end, +February);
    assert.equal(archive.billingAccount!.postpaidUsage!.issue, 'payment_unverified');
    assert.deepEqual(Object.values(archive.billingAccount!.postpaidUsage!.receipts!)[0].payment, payment.payment);
    assert.equal(archive.billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('one provider payment cannot settle two postpaid operations', async () => {
    const f = await fixture({ usageMinor: 1_200 });
    await f.run(inside);
    const first = f.payments.get('charge-1')!;
    f.adapter.postpaid!.charge = async request => {
        f.payments.set(first.payment.id, { ...first, postpaidCorrelation: { operationId: request.operationId, purpose: 'charge' } });
        return first.payment;
    };
    await f.run(later(inside));
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(state.outstandingMicros, micros(700));
    assert.equal(Object.keys(state.receipts!).length, 1);
    assert.equal(state.issue, 'payment_unverified');
    assert.equal(state.pending?.payment?.id, first.payment.id);
});

test('a second provider payment for a settled operation holds later collection without mutating the original receipt', async () => {
    const f = await fixture({ usageMinor: 800 });
    await f.run(inside);
    const first = f.payments.get('charge-1')!;
    const conflictingPayment = externalReference(scope, 'payment', 'unmatched-charge');
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...first, payment: conflictingPayment }, later(inside));
    await f.run(February);
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [500]);
    assert.equal(state.outstandingMicros, micros(300));
    assert.equal(state.issue, 'payment_unverified');
    assert.deepEqual(Object.values(state.receipts!)[0].payment, first.payment);
});

test('multiple payments found after a lost response prevent a later delivery from applying either payment', async () => {
    const f = await fixture({ usageMinor: 300 });
    f.mode('lost');
    await f.run(February);
    const first = f.payments.get('charge-1')!;
    const duplicate = { ...first, payment: externalReference(scope, 'payment', 'same-operation') };
    f.payments.set(duplicate.payment.id, duplicate);
    await f.run(later(February));
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, first, later(February));
    const saved = await f.read();
    assert.equal(+saved.localBilling!.paidThrough!.end, +February);
    assert.equal(saved.billingAccount!.postpaidUsage!.receipts, undefined);
    assert.equal(saved.billingAccount!.postpaidUsage!.issue, 'payment_unverified');
    assert.equal(saved.billingAccount!.postpaidUsage!.paymentConflict?.operationId, first.postpaidCorrelation!.operationId);
});

test('a reserved recording delivered during a renewal is billed once after the frozen renewal', async () => {
    const f = await fixture({ usageMinor: 300 });
    const id = 'accepted-recording', model = 'fixture', readyAt = later(February);
    const { aiModels, transcriptEnvelope } = buildPreflightExecutionLimits({ fundingSource: 'customer', provider: 'soniox',
        model, durationSeconds: 15, fileSize: 500 });
    const receipt = await mutateBillingAccount('owner', (ledger, user) => {
        user.localBilling!.tariffs = fixtureUsageTariffs('recurring', user.localBilling!.terms.catalogVersion, { transcription: '100' });
        user.localBilling!.allowance.transcriptionSeconds = 0;
        const period = ensureLocalPeriod(ledger, user.localBilling!, inside);
        const reserved = reserveLocalAudio(ledger, period, { id, consumedSeconds: 15, acceptedAt: inside, allowOverage: true, executionPolicy: {
            version: 1, id, parentReceiptId: id, fundingSource: 'customer', provider: 'soniox', model, aiModels, transcriptEnvelope,
            promptVersion: AI_PROMPT_VERSION, maximumAttempts: 2, plannerVersion: CURRENT_AI_PLANNER_VERSION, acceptedAt: inside.toISOString(),
        } });
        assert.equal(reserved.heldMicros, micros(100));
        return { id, reservationId: id, acceptedAt: inside, readyAt, consumedSeconds: 15, includedSeconds: 0,
            localUsage: { authSubject: 'owner', contractId: 'contract', periodId: period.id } };
    }, f.db.asDb());

    const entered = Promise.withResolvers<void>(), allowResponse = Promise.withResolvers<void>();
    const charge = f.adapter.postpaid!.charge;
    f.adapter.postpaid!.charge = async request => {
        entered.resolve();
        await allowResponse.promise;
        return charge(request);
    };
    const renewal = f.run(February);
    try {
        await Promise.race([entered.promise, renewal.then(() => assert.fail('The renewal did not submit.'))]);
        await settleCanonicalLocalTranscription('owner', receipt, f.db.asDb());
        await settleCanonicalLocalTranscription('owner', receipt, f.db.asDb());
        const { postpaidUsage } = (await f.read()).billingAccount!;
        assert.equal(postpaidUsage!.pending!.amountMinor, 1_300);
        assert.equal(postpaidUsage!.outstandingMicros, micros(400));
        assert.equal(postpaidUsage!.reservedMicros, 0);
    } finally {
        allowResponse.resolve();
        await renewal;
    }
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_300]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(100));
    await f.run(March);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_300, 1_100]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('only an explicit verified soft-decline retry submits a new operation for the same principal', async () => {
    const f = await fixture({ usageMinor: 500 });
    f.mode('failed');
    await f.run(inside);
    await f.run(later(inside));
    assert.equal(f.submissions.length, 1);
    const failed = (await f.read()).billingAccount!.postpaidUsage!.pending!;
    assert.equal(failed.retryable, true);
    await assert.rejects(retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 501, later(inside)), /cannot be retried/);
    f.mode('succeeded');
    const result = await retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 500, later(inside));
    assert.notEqual(result.operationId, failed.operationId);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [500, 500]);
    const end = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(end.outstandingMicros, 0);
    assert.equal(Object.values(end.failedAttempts!)[0].operationId, failed.operationId);
    assert.deepEqual(await retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 500, later(inside)),
        { operationId: result.operationId, status: 'paid' });
});

test('an out-of-order failed read cannot erase a pending dispute or authorize a replacement charge', async () => {
    const f = await fixture({ usageMinor: 500 });
    f.mode('lost');
    await f.run(inside);
    const payment = f.payments.get('charge-1')!;
    const dispute = externalReference(scope, 'dispute', 'pending-dispute');
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...payment, reversals: 'disputed',
        reversalDetails: [{ reference: dispute, status: 'pending' }] }, later(inside));
    const stale: PaymentSnapshot = { ...payment, status: 'failed', postpaidRetryable: true, postpaidChargeNoContinuation: true };
    f.payments.set(payment.payment.id, stale);
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, stale, later(inside));
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(state.issue, 'payment_reversed');
    assert.equal(state.pending?.retryable, undefined);
    assert.deepEqual(state.pending?.reversalEvidence, [dispute]);
    await assert.rejects(retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', state.pending!.operationId, 500, later(inside)), /cannot be retried/);
    assert.equal(f.submissions.length, 1);

    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...stale, reversalDetails: [{ reference: dispute, status: 'cleared' }] }, later(inside));
    const resolved = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(resolved.issue, 'payment_failed');
    assert.equal(resolved.pending?.retryable, true);
});

test('an exact older refund restores only its usage once and blocks later admission', async () => {
    const f = await fixture({ usageMinor: 800 });
    await f.run(inside);
    await f.run(February);
    const old = f.payments.get('charge-1')!;
    const refunded: PaymentSnapshot = { ...old, reversals: 'full', reversalDetails: [{ status: 'reversed', full: true,
        reference: externalReference(scope, 'refund', 'refund-1'), amount: { currency: 'USD', amountMinor: 500 } }] };
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, refunded, later(February));
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, refunded, later(February));
    const saved = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(saved.outstandingMicros, micros(500));
    assert.equal(saved.issue, 'payment_reversed');
    assert.throws(() => assertPostpaidAdmission(saved, 1, later(February)), /paused/);
});

test('a late historical reversal still finds its exact receipt after financial archive cutover', async () => {
    const f = await fixture({ usageMinor: 800, canceled: true });
    await f.run(inside);
    await f.run(February);
    const closedAt = later(February);
    await f.run(closedAt);
    const closed = await f.read();
    assert.ok(closed.billingAccount!.postpaidUsage!.closedAt);
    await retainFinancialSettlement(closed, f.db.asDb());
    f.db.collection('users').values.length = 0;
    const settlements = f.db.collection('billing_settlements');
    await settlements.updateOne({ _id: 'owner' }, { $set: { state: 'settled' } });

    const old = f.payments.get('charge-1')!;
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...old, reversals: 'full', reversalDetails: [{ status: 'reversed', full: true,
        reference: externalReference(scope, 'refund', 'archive-refund'), amount: { currency: 'USD', amountMinor: 500 } }] }, later(closedAt));
    const archive = await f.db.collection('billing_deleted_accounts').findOne({ authSubject: 'owner' }) as unknown as typeof closed;
    assert.equal(Object.keys(archive.billingAccount!.postpaidUsage!.receipts!).length, 2);
    assert.equal(archive.billingAccount!.postpaidUsage!.outstandingMicros, micros(500));
    assert.equal((await settlements.findOne({ _id: 'owner' }))?.state, 'pending');
});

test('Lifetime carries a subminimum balance and final settlement writes it off before revoking', async () => {
    const f = await fixture({ baseMinor: 0, usageMinor: 70 });
    await f.run(February);
    assert.equal(f.submissions.length, 0);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(70));
    assert.equal(+(await f.read()).billingAccount!.postpaidUsage!.cycle.end, +March);
    assert.deepEqual((await f.read()).localBilling!.initialPayment, deposit);

    const canceled = await fixture({ baseMinor: 0, usageMinor: 70, canceled: true });
    await canceled.run(February);
    assert.equal(canceled.submissions.length, 0);
    assert.deepEqual(canceled.revoked, [authorization.id]);
    assert.deepEqual((await canceled.read()).billingAccount!.postpaidUsage!.finalWriteOff, { micros: micros(70), at: February });
    assert.deepEqual((await canceled.read()).localBilling!.initialPayment, deposit);
});

test('renewal waits for delivered accepted transcription to post into its closing cycle', async () => {
    const f = await fixture({ usageMinor: 200 });
    const user = { authSubject: 'owner' };
    const localUsage = { storageHeldMicros: 0, uploads: {}, periods: { window: { contractId: 'contract' } },
        audio: { receipt: { id: 'receipt', periodId: 'window', state: 'reserved' } } };
    const accounts = f.db.collection('users');
    await accounts.updateOne(user, { $set: { 'billingAccount.localUsage': localUsage } });
    await f.db.collection('recordings').insertOne({ ...user, transcriptionReceipt: { id: 'receipt', readyAt: new Date(+February - 10_000),
        localUsage: { contractId: 'contract' } } });
    await f.run(February);
    assert.equal(f.submissions.length, 0);
    await accounts.updateOne(user, { $set: { 'billingAccount.localUsage.audio': {}, 'billingAccount.postpaidUsage.outstandingMicros': micros(300) } });
    await f.run(later(February));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_300]);
});

test('an erased account waits for accepted work, pays only final usage, and never extends coverage', async () => {
    const f = await fixture({ usageMinor: 300, erased: true });
    const archive = f.db.collection('billing_deleted_accounts');
    const subject = { authSubject: 'owner' };
    await archive.updateOne(subject, { $set: { 'billingAccount.postpaidUsage.reservedMicros': 500 } });
    await f.run(February);
    assert.equal(f.submissions.length, 0);
    await archive.updateOne(subject, { $set: { 'billingAccount.postpaidUsage.reservedMicros': 0 } });
    await f.run(later(February));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [300]);
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);
    assert.equal(Object.values((await f.read()).billingAccount!.postpaidUsage!.receipts!)[0].kind, 'final');
    await f.run(later(later(February)));
    assert.deepEqual(f.revoked, [authorization.id]);
    assert.ok((await f.read()).billingAccount!.postpaidUsage!.closedAt);
});

test('cancellation retires only an exact terminal renewal, collects residual usage, and preserves late evidence', async () => {
    const f = await fixture({ usageMinor: 300 });
    f.mode('failed');
    await f.run(February);
    const failed = f.payments.get('charge-1')!;
    const cancel = () => withBillingLease(f.db.asDb(), 'owner', (user, lease) =>
        schedulePostpaidCancellation(f.db.asDb(), user, lease, f.adapter, later(February)));
    f.payments.set(failed.payment.id, { ...failed, customerActionUrl: 'https://fixture.example/active-payment' });
    await assert.rejects(cancel(), /Check the current renewal/);
    f.payments.set(failed.payment.id, { ...failed, postpaidChargeNoContinuation: undefined });
    await assert.rejects(cancel(), /Check the current renewal/);
    assert.equal((await f.read()).localBilling!.cancelAtPeriodEnd, false);

    f.payments.set(failed.payment.id, failed);
    await cancel();
    const canceled = await f.read();
    assert.equal(canceled.localBilling!.cancelAtPeriodEnd, true);
    assert.equal(canceled.billingAccount!.postpaidUsage!.pending, undefined);
    assert.equal(canceled.billingAccount!.postpaidUsage!.issue, undefined);
    assert.deepEqual(Object.values(canceled.billingAccount!.postpaidUsage!.failedAttempts!)[0].payment, failed.payment);
    f.mode('succeeded');
    await f.run(later(February));
    await f.run(later(later(February)));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_300, 300]);
    assert.deepEqual(f.revoked, [authorization.id]);
    assert.equal((await f.read()).localBilling!.state, 'ended');
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);

    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...failed, status: 'succeeded' }, later(later(February)));
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.issue, 'payment_unverified');
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);
});

test('a cancellation request preserves the pending interim charge and its issue', async () => {
    const f = await fixture({ usageMinor: 800 });
    f.mode('lost');
    await f.run(inside);
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    await withBillingLease(f.db.asDb(), 'owner', (user, lease) => schedulePostpaidCancellation(f.db.asDb(), user, lease));
    const canceled = await f.read();
    assert.equal(canceled.localBilling!.cancelAtPeriodEnd, true);
    assert.deepEqual(canceled.billingAccount!.postpaidUsage!.pending, state.pending);
    assert.equal(canceled.billingAccount!.postpaidUsage!.issue, state.issue);
    assert.equal(f.revoked.length, 0);
});

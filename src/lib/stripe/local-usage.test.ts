import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { checkStorageAccess, checkTranscriptionAccess } from '@/lib/access-control';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod, localUsageWindow } from '@/lib/billing/local-usage';
import { createUsageTariffSnapshot } from '@/lib/billing/usage-tariff';
import type { ExternalReference, PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import { processLocalBillingRecovery, RECOVERY_DAYS } from './recovery';
import { buildUsageEvent } from './usage';
import { accountUpload } from '@/lib/integrations/accounting';
import { repairErasedUsageDelivery } from '@/lib/billing-runtime/erased-usage-delivery';
import { MemoryBillingDatabase, userFixture } from './test-support';
import { completeLocalUploadUsage, creditPrepaidFunds, getPrepaidState, ledgerKey, releaseLocalUploadUsage, reserveLocalUploadUsage } from './ledger';
import { cancelUnsubmittedLocalAudio, createTranscriptionReceipt, releaseTranscriptionReservation, settleCanonicalTranscription } from './transcription-receipt';

const GiB = 1024 ** 3;
const reference = <K extends ExternalReference['kind']>(kind: K): ExternalReference<K> =>
    ({ kind, id: `test-${kind}`, provider: 'fixture', merchantAccount: 'fixture-business', environment: 'test' });

function contract(overrides: Partial<LocalBillingAccount> = {}): LocalBillingAccount {
    const start = new Date('2026-01-31T14:00:00Z'), end = new Date('2099-02-28T14:00:00Z');
    const common = { catalogVersion: 'fixture', usageTier: 'recurring', currency: 'usd' } as const;
    return {
        version: 1, contractId: 'fixture-contract', customer: reference('customer'), offer: reference('offer'), subscription: reference('subscription'),
        source: 'subscription', state: 'active', terms: { planKey: 'standard', catalogVersion: 'fixture', price: { currency: 'usd', amountMinor: 1000 }, interval: 'month' },
        paidThrough: { start, end, payment: reference('payment') }, initialPayment: reference('payment'), activatedAt: start,
        tariffs: {
            transcription: createUsageTariffSnapshot({ ...common, kind: 'transcription', quantityUnit: 'weighted_15s_block', unitAmountDecimal: '0.25', minimumChargeMicros: 10_000 }),
            storage: createUsageTariffSnapshot({ ...common, kind: 'storage', quantityUnit: 'milliGiB', unitAmountDecimal: '0.02', minimumChargeMicros: 0 }),
        },
        allowance: { storageBytes: 2 * GiB, transcriptionSeconds: 60 },
        ...overrides,
    };
}

async function fixture(localBilling = contract(), overage = true) {
    const memory = new MemoryBillingDatabase();
    const owner = userFixture({
        planKey: 'standard', localBilling, stripeCustomerId: undefined, billingUsageTariffs: undefined,
        billingEntitlement: { source: 'subscription', grantedAt: localBilling.activatedAt },
        storageUsed: 0, totalRecordings: 0, totalDuration: 0, storagePeakUsed: 0, transcriptionUsed: 0,
        billingSettings: { allowOverage: overage },
    });
    await memory.collection('users').insertOne(owner as never);
    return { memory, db: memory.asDb(), owner };
}

async function managed(work: () => Promise<void>) {
    const previous = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    try { await work(); } finally { if (previous === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = previous; }
}

test('local included minutes reserve without a wallet, and accepted audio settles once after coverage ends', () => managed(async () => {
    const { owner, db, memory } = await fixture(contract(), false);
    assert.equal(checkStorageAccess(owner, GiB).allowed, true);
    assert.equal(checkTranscriptionAccess(owner, 45).allowed, true);
    const attempts = await Promise.allSettled(['one', 'two'].map(id => createTranscriptionReceipt(owner, id, 'attempt', 'gemini', 'gemini-3.5-transcribe', 15, 1024, db)));
    const fulfilled = attempts.filter(result => result.status === 'fulfilled');
    assert.equal(fulfilled.length, 1);
    const receipt = fulfilled[0].value;
    assert.equal(receipt.localUsage?.contractId, owner.localBilling!.contractId);
    assert.equal(receipt.includedSeconds, 45);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 0);
    memory.user().localBilling!.state = 'ended';
    assert.equal(checkTranscriptionAccess(memory.user(), 15).allowed, false);
    await Promise.all([settleCanonicalTranscription(owner.authSubject, receipt, db), settleCanonicalTranscription(owner.authSubject, receipt, db)]);
    assert.equal(memory.user().billingAccount!.receipts[ledgerKey(receipt.id)].chargedMicros, 0);
    assert.equal(memory.user().transcriptionUsed, 45);
    assert.deepEqual(memory.user().billingAccount!.outbox, {});
}));

test('weighted overage reserves only retail credit and releases undelivered usage without Stripe', t => managed(async () => {
    const hook = registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL?.endsWith('/billing-runtime/transcription-receipt.ts') && specifier.startsWith('@/lib/stripe/')) {
            assert.fail('Local usage must never load legacy accounting');
        }
        return next(specifier, context);
    } });
    t.after(() => hook.deregister());
    const { owner, db, memory } = await fixture();
    await creditPrepaidFunds(owner.authSubject, { id: 'topup-5', amountMicros: 5_000_000, source: 'fixture', reference: 'paid-5' }, db);
    const receipt = await createTranscriptionReceipt(owner, 'first', 'attempt', 'gemini', 'gemini-3.5-transcribe', 60, 1024, db);
    assert.equal(receipt.retailMicros, 20_000);
    assert.equal(receipt.includedSeconds, 60);
    await settleCanonicalTranscription(owner.authSubject, receipt, db);
    const second = await createTranscriptionReceipt(memory.user(), 'second', 'attempt', 'soniox', 'stt-async-v5', 15, 1024, db);
    assert.equal(second.retailMicros, 10_000);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 10_000);
    await releaseTranscriptionReservation(owner.authSubject, second, db);
    assert.deepEqual(getPrepaidState(memory.user()), { fundedMicros: 5_000_000, reservedMicros: 0, spentMicros: 20_000, availableMicros: 4_980_000 });
    assert.equal(buildUsageEvent(owner.authSubject, 'transcription', 180, memory.user(), { identifier: receipt.id }), undefined);
    assert.deepEqual(memory.user().billingAccount!.outbox, {});
}));

test('an accepted trial receipt settles without using the activated local contract allowance', () => managed(async () => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const trial = userFixture({ trialEndsAt: new Date('2099-01-01'), transcriptionUsed: 0, storageUsed: 0 });
    await memory.collection('users').insertOne(trial as never);
    const old = await createTranscriptionReceipt(trial, 'trial', 'attempt', 'soniox', 'stt-async-v5', 30, 1024, db);
    const activated = memory.user();
    activated.localBilling = contract();
    activated.planKey = 'standard';
    activated.billingEntitlement = { source: 'subscription', grantedAt: new Date() };
    const fresh = await createTranscriptionReceipt(memory.user(), 'new', 'attempt', 'soniox', 'stt-async-v5', 15, 1024, db);
    await settleCanonicalTranscription(trial.authSubject, fresh, db);
    await settleCanonicalTranscription(trial.authSubject, old, db);
    await settleCanonicalTranscription(trial.authSubject, old, db);
    const saved = memory.user();
    assert.equal(saved.transcriptionUsed, 15);
    assert.equal(currentLocalUsagePeriod(saved.billingAccount, activated.localBilling)?.includedSeconds, 15);
    assert.equal(saved.billingAccount?.receipts[ledgerKey(old.id)].consumedSeconds, 30);
    assert.deepEqual(saved.billingAccount?.outbox, {});
}));

test('out-of-order uploads share one funded peak and retained bytes are charged once at the next boundary', async () => {
    const { owner, db, memory } = await fixture();
    const firstMonth = new Date('2026-02-01T14:00:00Z'), secondMonth = new Date('2026-02-28T14:00:00Z');
    await creditPrepaidFunds(owner.authSubject, { id: 'topup-5', amountMicros: 5_000_000, source: 'fixture', reference: 'paid-5' }, db);
    await Promise.all([reserveLocalUploadUsage(owner.authSubject, 'large', 2 * GiB, firstMonth, db),
        reserveLocalUploadUsage(owner.authSubject, 'small', GiB, firstMonth, db)]);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 200_000);
    await completeLocalUploadUsage(owner.authSubject, 'small', GiB, 9, firstMonth, db);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 200_000);
    await completeLocalUploadUsage(owner.authSubject, 'large', 2 * GiB, 11, firstMonth, db);
    await completeLocalUploadUsage(owner.authSubject, 'large', 2 * GiB, 11, firstMonth, db);
    assert.equal(getPrepaidState(memory.user()).spentMicros, 200_000);
    assert.equal(memory.user().storageUsed, 3 * GiB);
    assert.equal(memory.user().totalRecordings, 2);
    assert.equal(memory.user().totalDuration, 20);
    await reserveLocalUploadUsage(owner.authSubject, 'later', GiB, secondMonth, db);
    assert.equal(getPrepaidState(memory.user()).spentMicros, 400_000);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 200_000);
    assert.equal(currentLocalUsagePeriod(memory.user().billingAccount, owner.localBilling!, secondMonth)?.storagePeakBytes, 3 * GiB);
    assert.equal(localUsageWindow(owner.localBilling!, secondMonth)?.end.toISOString(), '2026-03-31T14:00:00.000Z');
    await releaseLocalUploadUsage(owner.authSubject, 'later', db);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 0);
    assert.deepEqual(memory.user().billingAccount!.outbox, {});
});

test('unfunded storage cannot stage and an already persisted upload can settle after coverage ends', async () => {
    const { owner, db, memory } = await fixture();
    const at = new Date('2026-02-01T14:00:00Z');
    await reserveLocalUploadUsage(owner.authSubject, 'included', 2 * GiB, at, db);
    await assert.rejects(reserveLocalUploadUsage(owner.authSubject, 'excess', GiB, at, db), /Add prepaid usage credit/);
    assert.deepEqual(memory.user().uploadReservations, { included: 2 * GiB });
    await creditPrepaidFunds(owner.authSubject, { id: 'topup-5', amountMicros: 5_000_000, source: 'fixture', reference: 'paid-5' }, db);
    await reserveLocalUploadUsage(owner.authSubject, 'excess', GiB, at, db);
    await completeLocalUploadUsage(owner.authSubject, 'included', 2 * GiB, 9, at, db);
    memory.user().localBilling!.state = 'ended';
    memory.user().billingSettings.allowOverage = false;
    const after = new Date('2026-03-01T14:00:00Z');
    await assert.rejects(reserveLocalUploadUsage(owner.authSubject, 'new', GiB, after, db), /Paid service/);
    await completeLocalUploadUsage(owner.authSubject, 'excess', GiB, 11, after, db);
    const state = getPrepaidState(memory.user());
    assert.equal(state.reservedMicros, 0);
    assert.equal(state.spentMicros, 200_000);
    assert.equal(memory.user().storageUsed, 3 * GiB);
    assert.deepEqual(memory.user().billingAccount?.outbox, {});
});


test('an interrupted local admission releases the wallet hold once and cannot be replayed', () => managed(async () => {
    const { owner, db, memory } = await fixture();
    await creditPrepaidFunds(owner.authSubject, { id: 'topup-recovery', amountMicros: 5_000_000, source: 'fixture', reference: 'paid-recovery' }, db);
    const receipt = await createTranscriptionReceipt(owner, 'recording', 'first', 'gemini', 'gemini-3.5-transcribe', 60, 1024, db);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, receipt.retailMicros);
    await Promise.all([cancelUnsubmittedLocalAudio(owner.authSubject, 'recording', 'first', db), cancelUnsubmittedLocalAudio(owner.authSubject, 'recording', 'first', db)]);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 0);
    await assert.rejects(settleCanonicalTranscription(owner.authSubject, receipt, db), /reservation is unavailable/);
    const next = await createTranscriptionReceipt(memory.user(), 'recording', 'next', 'soniox', 'stt-async-v5', 60, 1024, db);
    assert.equal(next.includedSeconds, 60);
}));

test('a cancelled local admission cannot recreate its hold after the worker resumes', () => managed(async () => {
    const { owner, db, memory } = await fixture();
    // Recovery may win before the old worker creates either of its billing records.
    await cancelUnsubmittedLocalAudio(owner.authSubject, 'recording', 'interrupted', db);
    await assert.rejects(createTranscriptionReceipt(owner, 'recording', 'interrupted', 'soniox', 'stt-async-v5', 15, 1024, db), /attempt has been cancelled/);
    const next = await createTranscriptionReceipt(memory.user(), 'recording', 'next', 'soniox', 'stt-async-v5', 15, 1024, db);
    assert.equal(next.includedSeconds, 15);
}));


test('retained local storage starts recovery and a verified top-up restores the funded month', () => managed(async () => {
    const { owner, db, memory } = await fixture();
    memory.user().storageUsed = 3 * GiB;
    const removed: string[] = [];
    const remove = async (key: string) => { removed.push(key); };
    const first = await processLocalBillingRecovery(db, undefined, 10, remove);
    assert.equal(first.started, 1);
    const recovery = memory.user().billingRecovery!;
    assert.equal(recovery.localReason, 'storage');
    assert.equal(recovery.purgeAt.valueOf() - recovery.startedAt.valueOf(), RECOVERY_DAYS * 86_400_000);
    assert.deepEqual(recovery.warnings, [0]);
    assert.equal(checkStorageAccess(memory.user(), 0).allowed, false);
    assert.equal(getPrepaidState(memory.user()).spentMicros, 0);
    assert.deepEqual(removed, []);

    await creditPrepaidFunds(owner.authSubject, { id: 'recovery-5', amountMicros: 5_000_000, source: 'fixture', reference: 'paid-recovery-5' }, db);
    assert.equal((await processLocalBillingRecovery(db, undefined, 10, remove)).restored, 1);
    assert.equal(memory.user().billingRecovery, undefined);
    assert.equal(getPrepaidState(memory.user()).spentMicros, 200_000);
    assert.equal((await processLocalBillingRecovery(db, undefined, 10, remove)).started, 0);
    assert.equal(getPrepaidState(memory.user()).spentMicros, 200_000);
    assert.deepEqual(removed, []);
}));

test('local storage recovery waits for uploads and never purges against an uncertain automatic payment', () => managed(async () => {
    const { db, memory } = await fixture();
    memory.user().storageUsed = 3 * GiB;
    memory.user().uploadReservations = { pending: GiB };
    assert.equal((await processLocalBillingRecovery(db)).started, 0);
    delete memory.user().uploadReservations;
    assert.equal((await processLocalBillingRecovery(db)).started, 1);
    memory.user().billingRecovery!.purgeAt = new Date(0);
    memory.user().localAutomaticTopup = { enabled: true, revision: 1, thresholdMinor: 100, amountMinor: 500, dailyCapMinor: 1000, monthlyCapMinor: 2000,
        charge: { operationId: 'may-have-charged', authorization: reference('authorization'), customer: reference('customer'), amountMinor: 500, startedAt: new Date() },
    };
    const result = await processLocalBillingRecovery(db, undefined, 10, async () => assert.fail('An unresolved payment prevents deletion'));
    assert.equal(result.deferred, 1);
    assert.equal(result.purged, 0);
    assert.equal(memory.user().billingRecovery?.purgingAt, undefined);
}));

function renewalHistoryAdapter(local: LocalBillingAccount, mode: 'ended' | 'active' | 'next-page' | 'new-payment' | 'pending' | 'unverified-ended'): PaymentProviderAdapter {
    const { provider, merchantAccount, environment } = local.customer;
    const renewal = { ...reference('payment'), id: 'later-payment' };
    return {
        scope: { provider, merchantAccount, environment },
        startCheckout: async () => assert.fail(), retrieveCheckout: async () => assert.fail(), verifyWebhook: async () => assert.fail(),
        recurring: {
            retrieve: async () => ({ subscription: local.subscription!, customer: local.customer, offer: local.offer,
                status: mode === 'active' ? 'active' : 'ended', cancelAtPeriodEnd: true, nextBillingAt: local.paidThrough!.end.toISOString(),
                interval: 'month', ...(mode === 'unverified-ended' ? {} : { terminalForReplacement: true as const }) }),
            cancelAtPeriodEnd: async () => assert.fail(),
        },
        paymentHistory: { list: async ({ page = 0 }) => ({ payments: mode === 'new-payment' || mode === 'pending'
            ? [local.paidThrough!.payment, renewal] : [local.paidThrough!.payment],
            ...(mode === 'next-page' ? { nextPage: page + 1 } : {}) }) },
        retrievePayment: async ref => ({ payment: ref, customer: local.customer, kind: 'renewal',
            status: ref.id === renewal.id && mode === 'pending' ? 'pending' : 'succeeded',
            total: { amountMinor: 1000, currency: 'USD' }, netMinor: 1000, products: [], reversals: 'none',
            servicePeriods: [{ subscription: local.subscription!,
                startsAt: (ref.id === renewal.id ? local.paidThrough!.end : local.paidThrough!.start).toISOString(),
                endsAt: (ref.id === renewal.id ? new Date() : local.paidThrough!.end).toISOString() }] }),
    };
}

test('elapsed local coverage only starts recovery after a terminal contract and complete paid history', () => managed(async () => {
    const start = new Date('2026-01-31'), end = new Date('2026-02-28');
    const account = contract({ paidThrough: { start, end, payment: reference('payment') } });
    const { db, memory } = await fixture(account);
    memory.user().storageUsed = GiB;
    const remove = async () => assert.fail('Storage must remain available during the recovery window');
    assert.equal((await processLocalBillingRecovery(db, undefined, 10, remove)).deferred, 1);
    for (const mode of ['active', 'next-page', 'new-payment', 'pending', 'unverified-ended'] as const) {
        assert.equal((await processLocalBillingRecovery(db, renewalHistoryAdapter(account, mode), 10, remove)).deferred, 1);
        assert.equal(memory.user().billingRecovery, undefined);
    }
    assert.equal((await processLocalBillingRecovery(db, renewalHistoryAdapter(account, 'ended'), 10, remove)).started, 1);
    assert.equal(memory.user().billingRecovery?.localReason, 'contract_ended');
    assert.ok(memory.user().billingRecovery!.startedAt > end);
    memory.user().billingRecovery!.purgeAt = new Date(0);
    assert.equal((await processLocalBillingRecovery(db, renewalHistoryAdapter(account, 'new-payment'), 10, remove)).deferred, 1);
    assert.equal((await processLocalBillingRecovery(db, renewalHistoryAdapter(account, 'pending'), 10, remove)).deferred, 1);
    assert.equal(memory.user().billingRecovery?.purgingAt, undefined);
}));


test('a staged trial upload finishes exactly once after local activation without a new debit', () => managed(async () => {
    const { owner, db, memory } = await fixture();
    memory.user().uploadReservations = { 'frozen-trial': GiB };
    await assert.rejects(accountUpload(owner.authSubject, 'frozen-trial', GiB + 1, 10, db), /trial upload reservation is unavailable/);
    await Promise.all([accountUpload(owner.authSubject, 'frozen-trial', GiB, 10, db), accountUpload(owner.authSubject, 'frozen-trial', GiB, 10, db)]);
    assert.equal(memory.user().storageUsed, GiB);
    assert.equal(memory.user().totalRecordings, 1);
    assert.equal(memory.user().totalDuration, 10);
    assert.equal(memory.user().uploadReservations?.['frozen-trial'], undefined);
    assert.ok(memory.user().uploadReceipts?.['frozen-trial']);
    assert.equal(getPrepaidState(memory.user()).spentMicros, 0);
    await assert.rejects(accountUpload(owner.authSubject, 'not-accepted', GiB, 10, db), /trial upload reservation is unavailable/);
}));

test('confirmed unfunded retention after grace removes only media and keeps accepted billing evidence', () => managed(async () => {
    const { db, memory, owner } = await fixture();
    memory.user().localBilling!.allowance.transcriptionSeconds = 0;
    await creditPrepaidFunds(owner.authSubject, { id: 'retention-test-credit', amountMicros: 20_000, source: 'fixture', reference: 'retention-paid' }, db);
    const accepted = await createTranscriptionReceipt(owner, 'removed-fixture', 'accepted', 'soniox', 'stt-async-v5', 15, 1024, db);
    const progressing = await createTranscriptionReceipt(owner, 'processing-fixture', 'processing', 'soniox', 'stt-async-v5', 15, 1024, db);
    memory.user().storageUsed = 3 * GiB;
    assert.equal((await processLocalBillingRecovery(db)).started, 1);
    const recovery = memory.user().billingRecovery!;
    recovery.startedAt = new Date(Date.now() - 31 * 86_400_000);
    recovery.purgeAt = new Date(recovery.startedAt.getTime() + 30 * 86_400_000);
    for (const name of ['recordings', 'export_jobs', 'contacts', 'search_embedding_cache', 'export_object_cleanup']) {
        const rows = memory.collection(name);
        Object.assign(rows, { updateMany: async () => ({ modifiedCount: 0 }), deleteMany: async (filter: { authSubject?: string; subject?: string }) => {
            rows.values = rows.values.filter(row => filter.authSubject ? row.authSubject !== filter.authSubject : row.subject !== filter.subject);
        } });
    }
    const recordings = memory.collection('recordings');
    Object.assign(recordings, { async deleteOne(filter: Record<string, unknown>) {
        const row = await recordings.findOne(filter);
        if (row) recordings.values = recordings.values.filter(candidate => candidate._id !== row._id);
        return { deletedCount: Number(Boolean(row)) };
    } });
    recordings.values.push(
        { _id: 'removed-fixture', authSubject: owner.authSubject, r2Key: 'fixture/retained.wav',
            transcript: 'fixture transcript', transcriptionReceipt: { ...accepted, readyAt: new Date() } },
        { _id: 'processing-fixture', authSubject: owner.authSubject, r2Key: 'fixture/processing.wav', transcriptionReceipt: progressing },
    );
    const removed: string[] = [];
    const remove = async (resource: string) => { removed.push(resource); };
    const first = await processLocalBillingRecovery(db, undefined, 10, remove);
    assert.equal(first.purged, 1);
    assert.deepEqual(removed, ['fixture/retained.wav', 'fixture/processing.wav']);
    assert.deepEqual(memory.collection('recordings').values, []);
    assert.ok(memory.user().billingRecovery?.purgedAt);
    assert.ok(memory.user().localBilling);
    const deliveries = memory.collection('billing_local_erased_audio').values;
    assert.equal(deliveries.length, 1);
    assert.equal(JSON.stringify(deliveries).includes('fixture transcript'), false);
    assert.deepEqual(await repairErasedUsageDelivery(db), { settled: 1, failed: 0 });
    assert.ok(memory.user().billingAccount!.receipts[ledgerKey(accepted.id)]);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, progressing.retailMicros);
    await settleCanonicalTranscription(owner.authSubject, progressing, db);
    assert.equal(getPrepaidState(memory.user()).reservedMicros, 0);
}));

import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from '@/lib/billing/amounts';
import { MICROS_PER_CENT } from '@/lib/billing/catalog';
import { ensureLocalPeriod, reserveLocalAudio } from '@/lib/billing/local-usage';
import { prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { assertPostpaidAdmission, createPostpaidUsage, updatePostpaidUsage } from '@/lib/billing/postpaid-usage';
import { externalReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { buildPreflightExecutionLimits } from '@/lib/transcription/ai-work-plan';
import { CURRENT_AI_PLANNER_VERSION } from '@/lib/transcription/processing-policy';
import { AI_PROMPT_VERSION } from '@/services/ai/prompts';
import { contractFixture, fixtureUsageTariffs, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { getBillingAccount, ledgerKey, mutateBillingAccount } from './account-ledger';
import { withBillingLease } from './account-lock';
import { retainFinancialSettlement } from './local-account-closeout';
import { settleCanonicalLocalTranscription } from './local-audio-settlement';
import { reconcilePostpaidPayment, retryPostpaidCollection, schedulePostpaidCancellation, sweepPostpaidCollections } from './postpaid-collections';
import { scheduleStorageAddon, storageAddonsStatus } from './storage-addon';
import type { ConfiguredDodoRuntime } from './dodo-config';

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
    const localBilling = contractFixture({ contractId: 'contract', customer, offer,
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
    const run = (at: Date, allowNewCharges = true) =>
        sweepPostpaidCollections(db.asDb(), adapter, allowNewCharges, at, erased);
    return { db, ledger, run, read, adapter, submissions, payments, revoked, mode: (value: string) => { submission = value; } };
}

test('a $7.99 usage balance waits and becomes part of one $17.99 renewal', async () => {
    const f = await fixture({ usageMinor: 799 });
    assert.doesNotThrow(() => assertPostpaidAdmission(f.ledger.postpaidUsage, 1, inside));
    await f.run(inside);
    assert.equal(f.submissions.length, 0);
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_799]);
    const [receipt] = Object.values((await f.read()).billingAccount!.postpaidUsage!.receipts!);
    assert.deepEqual([receipt.kind, receipt.baseMinor, receipt.usageMinor], ['renewal', 1_000, 799]);
});

test('soft-deleted accounts cannot fill the live collection page and hide a due payment', async () => {
    const f = await fixture({ usageMinor: 800 });
    const owner = await f.read();
    const rows = f.db.collection('users');
    for (let index = 0; index < 10; index++) {
        rows.values.unshift({
            ...userFixture({ authSubject: `deleted-${index}`, localBilling: owner.localBilling }),
            softDelete: { isDeleted: true },
            billingAccount: { ...owner.billingAccount, postpaidUsage: { ...owner.billingAccount!.postpaidUsage, nextCheckAt: January } },
        });
    }
    assert.deepEqual(await f.run(inside), { checked: 1, failed: 0 });
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800]);
    await rows.updateOne({ authSubject: 'owner' }, { $set: { 'softDelete.isDeleted': true } });
    assert.deepEqual(await f.run(inside), { checked: 0, failed: 0 });
    assert.equal(await rows.countDocuments({ 'softDelete.isDeleted': true, 'billingAccount.postpaidUsage.outstandingMicros': micros(800) }), 10);
});

test('the threshold collects exactly $8 after admission pauses and renews the base at month-end', async () => {
    const f = await fixture({ usageMinor: 800 });
    assert.throws(() => assertPostpaidAdmission(f.ledger.postpaidUsage, 1, inside), /paused/);
    await Promise.all([f.run(inside), f.run(inside)]);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800, 1_000]);
    const updated = await f.read();
    assert.deepEqual(updated.localBilling!.paidThrough, { start: February, end: March, payment: f.payments.get('charge-2')!.payment });
    assert.equal(updated.billingAccount!.postpaidUsage!.outstandingMicros, 0);
    assert.deepEqual(Object.values(updated.billingAccount!.postpaidUsage!.receipts!).map(row => [row.kind, row.baseMinor, row.usageMinor]),
        [['threshold', 0, 800], ['renewal', 1_000, 0]]);
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, f.payments.get('charge-2')!, later(February));
    assert.equal(Object.keys((await f.read()).billingAccount!.postpaidUsage!.receipts!).length, 2);
});

async function storageFixture(usageMinor = 0, smallAmountMinor = 400) {
    const f = await fixture({ usageMinor });
    const db = f.db.asDb();
    const draft = prepareOfferPublication({
        offers: [{ key: 'pro', name: 'Pro', description: '', features: [], interval: 'month', amountMinor: 1000, storageBytes: 100,
            weightedSeconds: 100, storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1', postpaid: true }],
        bindings: [{ key: 'pro', productId: offer.id }],
        storageAddons: [{ key: 'archive-1', name: '1 GiB', storageBytes: 1024 ** 3, amountMinor: smallAmountMinor },
            { key: 'archive-5', name: '5 GiB', storageBytes: 5 * 1024 ** 3, amountMinor: 1400 }],
    }, scope);
    const publication = await publishOfferCatalog(db, draft, null, 'fixture-admin', async () => {});
    const runtime: ConfiguredDodoRuntime = { adapter: f.adapter, scope, publication, collectionStatus: 'ready' };
    const [small, large] = publication.storageAddons!;
    const select = (version: string | null, expectedChangeId: string | null = null, now = inside, renewal = February,
        configured: ConfiguredDodoRuntime | null = runtime) => scheduleStorageAddon(db, 'owner',
        { version, expectedChangeId, expectedRenewalAt: renewal.toISOString() }, () => now, async () => configured);
    return { ...f, database: db, runtime, small, large, select };
}

test('a pack freezes only on the combined renewal and removal lowers the next period quota', async () => {
    const f = await storageFixture(1_100);
    await mutateBillingAccount('owner', (ledger, user) => ensureLocalPeriod(ledger, user.localBilling!, inside), f.database);
    await f.select(f.small.version);
    const requested = await f.read();
    assert.equal(storageAddonsStatus(requested, f.runtime, inside)?.effectiveBytes, 100);
    assert.equal(requested.billingSettings.allowOverage, false);
    assert.deepEqual(requested.localBilling?.scheduledStorageAddon?.tier, f.small);

    await f.run(inside);
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800, 1700]);
    const paid = await f.read();
    assert.equal(paid.storageAllocation, 100 + f.small.storageBytes);
    assert.equal(paid.billingSettings.allowOverage, false);
    assert.deepEqual(paid.localBilling?.paidThrough?.storageAddon, f.small);
    assert.equal(paid.localBilling?.scheduledStorageAddon, undefined);
    const [threshold, renewal] = Object.values(paid.billingAccount!.postpaidUsage!.receipts!);
    assert.equal(threshold.storageAddon, undefined);
    assert.deepEqual(renewal.storageAddon, f.small);
    assert.deepEqual([renewal.baseMinor, renewal.usageMinor, renewal.amountMinor], [1000, 300, 1700]);
    await mutateBillingAccount('owner', (ledger, user) => {
        assert.equal(ensureLocalPeriod(ledger, user.localBilling!, later(February)).allowance.storageBytes, paid.storageAllocation);
        user.storageUsed = 1024;
    }, f.database);

    await f.select(null, null, later(February), March, null);
    await reconcilePostpaidPayment(f.database, f.adapter, f.payments.get('charge-2')!, later(February));
    assert.equal((await f.read()).localBilling?.scheduledStorageAddon?.tier, null);
    await f.run(March);
    const removed = await f.read();
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800, 1700, 1000]);
    assert.equal(removed.localBilling?.paidThrough?.storageAddon, undefined);
    assert.equal(removed.storageAllocation, 100);
    assert.equal(removed.storageUsed, 1024);
    assert.equal(ensureLocalPeriod(removed.billingAccount!, removed.localBilling!, later(March)).allowance.storageBytes, 100);
    assert.deepEqual(Object.values(removed.billingAccount!.localUsage!.periods).map(period => period.allowance.storageBytes), [100, paid.storageAllocation, 100]);
});

test('stale choices, booking during renewal, and unscoped tiers cannot replace a frozen pack', async () => {
    const f = await storageFixture();
    const owner = await f.read();
    const other = { ...f.runtime, scope: { ...scope, merchantAccount: 'other' } };
    assert.equal(storageAddonsStatus(owner, other, inside), undefined);
    await assert.rejects(f.select(f.small.version, null, inside, February, other), /does not match/);
    await f.select(f.small.version);
    const first = (await f.read()).localBilling!.scheduledStorageAddon!;
    await f.select(f.small.version);
    assert.equal((await f.read()).localBilling!.scheduledStorageAddon!.id, first.id);
    await assert.rejects(f.select(f.large.version), /Refresh/);
    await f.select(f.large.version, first.id);
    const latest = (await f.read()).localBilling!.scheduledStorageAddon!;
    await f.select(null, latest.id, inside, February, null);
    assert.equal((await f.read()).localBilling!.scheduledStorageAddon, undefined);
    await f.select(f.small.version);
    f.mode('failed');
    await f.run(February);
    const pending = (await f.read()).billingAccount!.postpaidUsage!.pending!;
    assert.deepEqual(pending.storageAddon, f.small);
    await assert.rejects(f.select(null, null, February), /active Standard or Pro billing period/);
    assert.equal((await f.read()).localBilling!.paidThrough!.storageAddon, undefined);
    f.mode('succeeded');
    await retryPostpaidCollection(f.database, f.adapter, 'owner', pending.operationId, pending.amountMinor, later(February));
    assert.deepEqual((await f.read()).localBilling!.paidThrough!.storageAddon, f.small);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1400, 1400]);
});

test('concurrent storage pack selections cannot overwrite the winning choice', async () => {
    const f = await storageFixture();
    const tiers = [f.small, f.large];
    const results = await Promise.allSettled(tiers.map(tier => f.select(tier.version)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.match(String(rejected?.reason), /Billing is updating|Refresh/);
    const winner = tiers[results.findIndex(result => result.status === 'fulfilled')];
    assert.deepEqual((await f.read()).localBilling?.scheduledStorageAddon?.tier, winner);
    assert.deepEqual(f.submissions, []);
});

test('a combined renewal above the provider principal limit enters review without issuing a charge', async () => {
    const f = await storageFixture(101, MAX_PAYMENT_PRINCIPAL_MINOR - 1000);
    await f.select(f.small.version);
    await f.run(February);
    assert.deepEqual(f.submissions, []);
    const user = await f.read();
    assert.equal(user.billingAccount?.postpaidUsage?.issue, 'billing_cycle_unverified');
    assert.equal(user.localBilling?.paidThrough?.storageAddon, undefined);
});

test('$18 of delivered usage permits two $8 charges and one $12 base-and-remainder renewal', async () => {
    const f = await fixture({ usageMinor: 1_800 });
    await f.run(inside);
    await f.run(later(inside));
    await f.run(later(later(inside)));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800, 800]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(200));
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800, 800, 1_200]);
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

test('previously submitted charges settle at the saved amount while new collection is paused', async (t) => {
    const quotes = [['monthly interim', 1_000, 500, 'threshold'], ['Lifetime interim', 0, 800, 'threshold'],
        ['Lifetime month-end', 0, 100, 'renewal']] as const;
    for (const [label, baseMinor, priorChargeMinor, kind] of quotes) {
        await t.test(label, async () => {
            const f = await fixture({ baseMinor, usageMinor: priorChargeMinor + 600 });
            const { cycle, contractId, purchaseOperationId } = f.ledger.postpaidUsage!;
            const operationId = 'previous-threshold';
            const payment = externalReference(scope, 'payment', 'previous-charge');
            const startedAt = kind === 'renewal' ? February : inside;
            await f.db.collection('users').updateOne({ authSubject: 'owner' }, { $set: {
                'billingAccount.postpaidUsage.pending': { customer, offer, authorization, cycle, contractId, purchaseOperationId,
                    operationId, startedAt, kind, baseMinor: 0, usageMinor: priorChargeMinor, amountMinor: priorChargeMinor,
                    ...(kind === 'renewal' ? { nextCycle: { start: February, end: March } } : {}) },
                'billingAccount.postpaidUsage.nextCheckAt': later(startedAt),
            } });
            f.payments.set(payment.id, { payment, customer, authorization, kind: 'on_demand', status: 'succeeded',
                postpaidCorrelation: { operationId, purpose: 'charge' }, taxMinor: 40, netMinor: priorChargeMinor,
                total: { currency: 'USD', amountMinor: priorChargeMinor + 40 }, products: [], servicePeriods: [], reversals: 'none' });

            await f.run(later(startedAt), false);
            const settled = (await f.read()).billingAccount!.postpaidUsage!;
            assert.equal(settled.pending, undefined);
            assert.equal(settled.receipts?.[ledgerKey(operationId)]?.amountMinor, priorChargeMinor);
            assert.equal(settled.outstandingMicros, micros(600));
            assert.equal(f.submissions.length, 0);

            if (kind === 'renewal') assert.equal(+settled.cycle.end, +March);
            await f.run(later(February));
            assert.deepEqual(f.submissions.map(charge => charge.amountMinor), baseMinor ? [baseMinor + 600] : []);
            if (!baseMinor) assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(600));
        });
    }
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
    const f = await fixture({ usageMinor: 1_800 });
    await f.run(inside);
    const first = f.payments.get('charge-1')!;
    f.adapter.postpaid!.charge = async request => {
        f.payments.set(first.payment.id, { ...first, postpaidCorrelation: { operationId: request.operationId, purpose: 'charge' } });
        return first.payment;
    };
    await f.run(later(inside));
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(state.outstandingMicros, micros(1_000));
    assert.equal(Object.keys(state.receipts!).length, 1);
    assert.equal(state.issue, 'payment_unverified');
    assert.equal(state.pending?.payment?.id, first.payment.id);
});

test('a second provider payment for a settled operation holds later collection without mutating the original receipt', async () => {
    const f = await fixture({ usageMinor: 1_100 });
    await f.run(inside);
    const first = f.payments.get('charge-1')!;
    const conflictingPayment = externalReference(scope, 'payment', 'unmatched-charge');
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...first, payment: conflictingPayment }, later(inside));
    await f.run(February);
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800]);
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
    const f = await fixture({ usageMinor: 800 });
    f.mode('failed');
    await f.run(inside);
    await f.run(later(inside));
    assert.equal(f.submissions.length, 1);
    const failed = (await f.read()).billingAccount!.postpaidUsage!.pending!;
    assert.equal(failed.retryable, true);
    await assert.rejects(retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 801, later(inside)), /cannot be retried/);
    f.mode('succeeded');
    const result = await retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 800, later(inside));
    assert.notEqual(result.operationId, failed.operationId);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800, 800]);
    const end = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(end.outstandingMicros, 0);
    assert.equal(Object.values(end.failedAttempts!)[0].operationId, failed.operationId);
    assert.deepEqual(await retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 800, later(inside)),
        { operationId: result.operationId, status: 'paid' });
});

test('an out-of-order failed read cannot erase a pending dispute or authorize a replacement charge', async () => {
    const f = await fixture({ usageMinor: 800 });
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
    await assert.rejects(retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', state.pending!.operationId, 800, later(inside)), /cannot be retried/);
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
        reference: externalReference(scope, 'refund', 'refund-1'), amount: { currency: 'USD', amountMinor: 800 } }] };
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, refunded, later(February));
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, refunded, later(February));
    const saved = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(saved.outstandingMicros, micros(800));
    assert.equal(saved.issue, 'payment_reversed');
    assert.throws(() => assertPostpaidAdmission(saved, 1, later(February)), /paused/);
});

test('a late historical reversal still finds its exact receipt after financial archive cutover', async () => {
    const f = await fixture({ usageMinor: 1_100, canceled: true });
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
        reference: externalReference(scope, 'refund', 'archive-refund'), amount: { currency: 'USD', amountMinor: 800 } }] }, later(closedAt));
    const archive = await f.db.collection('billing_deleted_accounts').findOne({ authSubject: 'owner' }) as unknown as typeof closed;
    assert.equal(Object.keys(archive.billingAccount!.postpaidUsage!.receipts!).length, 2);
    assert.equal(archive.billingAccount!.postpaidUsage!.outstandingMicros, micros(800));
    assert.equal((await settlements.findOne({ _id: 'owner' }))?.state, 'pending');
});

test('Lifetime admits new work until its $50 threshold, then settles one $50 charge', async () => {
    const f = await fixture({ baseMinor: 0, usageMinor: 4_999 });
    await f.run(inside);
    assert.equal(f.submissions.length, 0);
    assert.doesNotThrow(() => assertPostpaidAdmission(f.ledger.postpaidUsage, 1, inside));
    assert.equal(+f.ledger.postpaidUsage!.nextCheckAt, +February);

    await mutateBillingAccount('owner', ledger => {
        const state = ledger.postpaidUsage!;
        updatePostpaidUsage(state, { accrue: micros(1), at: inside });
        assert.equal(+state.nextCheckAt, +inside);
        assert.throws(() => assertPostpaidAdmission(state, 1, inside), /paused/);
    }, f.db.asDb());
    await f.run(inside, false);
    assert.equal(f.submissions.length, 0);
    await f.run(later(inside));
    const settled = (await f.read()).billingAccount!.postpaidUsage!;
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [5_000]);
    assert.equal(settled.outstandingMicros, 0);
    assert.doesNotThrow(() => assertPostpaidAdmission(settled, 1, inside));
    await f.run(February);
    assert.equal(f.submissions.length, 1);
});

test('Lifetime carries a $7.99 balance and collects once the monthly total reaches $8 and collection is enabled', async () => {
    const f = await fixture({ baseMinor: 0, usageMinor: 799 });
    await f.run(February, false);
    assert.equal(f.submissions.length, 0);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(799));
    assert.equal(+(await f.read()).billingAccount!.postpaidUsage!.cycle.end, +March);
    assert.deepEqual((await f.read()).localBilling!.initialPayment, deposit);
    await mutateBillingAccount('owner', ledger => updatePostpaidUsage(ledger.postpaidUsage!, {
        accrue: micros(1), at: later(February),
    }), f.db.asDb());
    await f.run(March, false);
    assert.equal(f.submissions.length, 0);
    await f.run(later(March));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [800]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('Lifetime leaves the cycle and carried balance intact when the mandate belongs to a different purchase', async t => {
    const f = await fixture({ baseMinor: 0, usageMinor: 799 });
    t.mock.method(f.adapter.postpaid!, 'retrieveAuthorization', async () => ({
        status: 'ready', authorization, customer, offer, operationId: 'different-setup', hasPaymentMethod: true,
    }));

    assert.deepEqual(await f.run(February, false), { checked: 0, failed: 1 });
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.deepEqual(state.cycle, { start: January, end: February });
    assert.equal(state.outstandingMicros, micros(799));
    assert.deepEqual(f.submissions, []);
});

test('final settlement keeps the $1 floor for Lifetime and recurring customers', async (t) => {
    for (const [label, baseMinor] of [['monthly', 1_000], ['Lifetime', 0]] as const) {
        await t.test(label, async () => {
            const small = await fixture({ baseMinor, usageMinor: 99, canceled: true });
            await small.run(February);
            assert.equal(small.submissions.length, 0);
            assert.deepEqual(small.revoked, [authorization.id]);
            assert.deepEqual((await small.read()).billingAccount!.postpaidUsage!.finalWriteOff, { micros: micros(99), at: February });

            const payable = await fixture({ baseMinor, usageMinor: 100, canceled: true });
            await payable.run(February, false);
            assert.equal(payable.submissions.length, 0);
            assert.deepEqual(payable.revoked, []);
            await payable.run(later(February));
            assert.deepEqual(payable.submissions.map(charge => charge.amountMinor), [100]);
            const [receipt] = Object.values((await payable.read()).billingAccount!.postpaidUsage!.receipts!);
            assert.equal(receipt.kind, 'final');
        });
    }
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

test('renewal waits for known pre-cutoff delivery in the erased recording outbox', async () => {
    const f = await fixture({ usageMinor: 200 });
    const user = { authSubject: 'owner' };
    const accounts = f.db.collection('users');
    await accounts.updateOne(user, { $set: { 'billingAccount.localUsage': {
        uploads: {}, periods: { window: { contractId: 'contract' } },
        audio: { receipt: { id: 'receipt', periodId: 'window', state: 'reserved' } },
    } } });
    await f.db.collection('billing_local_erased_audio').insertOne({ _id: ledgerKey('receipt'), subject: user.authSubject,
        localUsage: { contractId: 'contract' }, readyAt: new Date(+February - 1) });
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
    await archive.updateOne(subject, { $set: { 'softDelete.isDeleted': true, 'billingAccount.postpaidUsage.reservedMicros': 500 } });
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

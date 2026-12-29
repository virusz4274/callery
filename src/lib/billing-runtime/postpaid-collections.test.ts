import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from '@/lib/billing/amounts';
import { MICROS_PER_CENT } from '@/lib/billing/catalog';
import { ensureLocalPeriod, reserveLocalAudio } from '@/lib/billing/local-usage';
import { prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { nextPostpaidCollection } from '@/lib/billing/postpaid-collection';
import { assertPostpaidAdmission, createPostpaidUsage, updatePostpaidUsage } from '@/lib/billing/postpaid-usage';
import { externalReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { buildPreflightExecutionLimits } from '@/lib/transcription/ai-work-plan';
import { CURRENT_AI_PLANNER_VERSION } from '@/lib/transcription/processing-policy';
import { AI_PROMPT_VERSION } from '@/services/ai/prompts';
import { contractFixture, fixtureUsageTariffs, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import type { UsagePlan } from '../../../shared/postpaid-terms';
import { getBillingAccount, ledgerKey, mutateBillingAccount } from './account-ledger';
import { withBillingLease } from './account-lock';
import { retainFinancialSettlement } from './local-account-closeout';
import { settleCanonicalLocalTranscription } from './local-audio-settlement';
import { reconcilePostpaidPayment, retryPostpaidCollection, schedulePostpaidCancellation, sweepPostpaidCollections } from './postpaid-collections';
import { openLocalBillingPeriod } from './local-usage-ledger';
import { scheduleStorageAddon, storageAddonsStatus } from './storage-addon';
import type { ConfiguredDodoRuntime } from './dodo-config';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const offer = externalReference(scope, 'offer', 'plan');
const authorization = externalReference(scope, 'authorization', 'mandate');
const deposit = externalReference(scope, 'payment', 'initial');
const January = new Date('2026-01-31T18:00:00Z');
const February = new Date('2026-02-28T18:00:00Z');
const March = new Date('2026-03-31T18:00:00Z');
const April = new Date('2026-04-30T18:00:00Z');
const May = new Date('2026-05-31T18:00:00Z');
const June = new Date('2026-06-30T18:00:00Z');
const July = new Date('2026-07-31T18:00:00Z');
const inside = new Date('2026-02-10T18:00:00Z');
const later = (at: Date) => new Date(+at + 120_000);
const micros = (minor: number) => minor * MICROS_PER_CENT;

async function fixture({ usagePlan = 'standard', usageMinor = 0, erased = false, canceled = false }: {
    usagePlan?: UsagePlan; usageMinor?: number; erased?: boolean; canceled?: boolean;
} = {}) {
    const founder = usagePlan === 'lifetime';
    const baseMinor = { standard: 1_000, pro: 2_000, lifetime: 0 }[usagePlan];
    const db = new MemoryBillingDatabase();
    const ledger = getBillingAccount({});
    const state = createPostpaidUsage({ contractId: 'contract', customer, offer, authorization, purchaseOperationId: 'setup', usagePlan, baseMinor,
        cycle: { start: January, end: February } });
    ledger.postpaidUsage = state;
    updatePostpaidUsage(state, { accrue: micros(usageMinor), at: inside });
    const baseline = contractFixture();
    const localBilling = contractFixture({ contractId: 'contract', customer, offer,
        source: founder ? 'lifetime' : 'subscription', initialPayment: deposit, activatedAt: January, cancelAtPeriodEnd: canceled,
        paidThrough: founder ? undefined : { start: January, end: February, payment: deposit },
        ...(founder ? { lifetimeUsageOffer: offer, allowance: { storageBytes: 0, transcriptionSeconds: 0 },
            tariffs: fixtureUsageTariffs('lifetime', baseline.terms.catalogVersion, { storage: '0.005', transcription: '0.875' }) } : {}),
        terms: { ...baseline.terms, planKey: usagePlan, postpaid: true, price: { currency: 'USD', amountMinor: founder ? 20_000 : baseMinor },
            interval: founder ? 'lifetime' : 'month' } });
    const collection = erased ? 'billing_deleted_accounts' : 'users';
    await db.collection(collection).insertOne({ ...userFixture({ authSubject: 'owner', localBilling, billingAccount: ledger, planKey: usagePlan,
        billingEntitlement: { source: localBilling.source, reference: localBilling.contractId, grantedAt: January } }) });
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
    const accrue = (minor: number, at: Date) => mutateBillingAccount('owner', ledger =>
        updatePostpaidUsage(ledger.postpaidUsage!, { accrue: micros(minor), at }), db.asDb());
    return { db, ledger, run, read, adapter, submissions, payments, revoked, accrue, mode: (value: string) => { submission = value; } };
}

test('postpaid setup requires an explicit supported tier consistent with the payment schedule', async () => {
    const f = await fixture();
    const input = f.ledger.postpaidUsage!;
    const missing = { ...input, usagePlan: undefined as unknown as UsagePlan };
    assert.throws(() => createPostpaidUsage(missing), /Invalid postpaid/);
    assert.throws(() => createPostpaidUsage({ ...input, usagePlan: 'internal' as UsagePlan }), /Invalid postpaid/);
    assert.throws(() => createPostpaidUsage({ ...input, usagePlan: 'lifetime' }), /Invalid postpaid/);
    assert.throws(() => createPostpaidUsage({ ...input, baseMinor: 0 }), /Invalid postpaid/);
    assert.throws(() => assertPostpaidAdmission(missing, 1, inside), /paused/);
    assert.deepEqual(nextPostpaidCollection(missing, February, false), { kind: 'review' });
});

test('an explicitly priced Pro contract keeps the Pro trigger and a mismatched purchased tier blocks collection', async () => {
    const f = await fixture({ usagePlan: 'pro', usageMinor: 1_100 });
    await mutateBillingAccount('owner', (ledger, user) => {
        ledger.postpaidUsage!.baseMinor = 1_000;
        user.localBilling!.terms.price.amountMinor = 1_000;
        assert.doesNotThrow(() => assertPostpaidAdmission(ledger.postpaidUsage, 1, inside));
    }, f.db.asDb());
    await f.run(inside);
    assert.deepEqual(f.submissions, []);
    await mutateBillingAccount('owner', (_ledger, user) => { user.localBilling!.terms.planKey = 'standard'; }, f.db.asDb());
    await f.run(February);
    assert.deepEqual(f.submissions, []);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(1_100));
});

test('a $10.99 usage balance waits and becomes part of one $20.99 renewal', async () => {
    const f = await fixture({ usageMinor: 1_099 });
    assert.doesNotThrow(() => assertPostpaidAdmission(f.ledger.postpaidUsage, 1, inside));
    await f.run(inside);
    assert.equal(f.submissions.length, 0);
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [2_099]);
    const [receipt] = Object.values((await f.read()).billingAccount!.postpaidUsage!.receipts!);
    assert.deepEqual([receipt.kind, receipt.baseMinor, receipt.usageMinor], ['renewal', 1_000, 1_099]);
});

test('soft-deleted accounts cannot fill the live collection page and hide a due payment', async () => {
    const f = await fixture({ usageMinor: 1_100 });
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
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_100]);
    await rows.updateOne({ authSubject: 'owner' }, { $set: { 'softDelete.isDeleted': true } });
    assert.deepEqual(await f.run(inside), { checked: 0, failed: 0 });
    assert.equal(await rows.countDocuments({ 'softDelete.isDeleted': true, 'billingAccount.postpaidUsage.outstandingMicros': micros(1_100) }), 10);
});

test('the threshold collects exactly $11 after admission pauses and renews the base at month-end', async () => {
    const f = await fixture({ usageMinor: 1_100 });
    assert.throws(() => assertPostpaidAdmission(f.ledger.postpaidUsage, 1, inside), /paused/);
    await Promise.all([f.run(inside), f.run(inside)]);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_100]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_100, 1_000]);
    const updated = await f.read();
    assert.deepEqual(updated.localBilling!.paidThrough, { start: February, end: March, payment: f.payments.get('charge-2')!.payment });
    assert.equal(updated.billingAccount!.postpaidUsage!.outstandingMicros, 0);
    assert.deepEqual(Object.values(updated.billingAccount!.postpaidUsage!.receipts!).map(row => [row.kind, row.baseMinor, row.usageMinor]),
        [['threshold', 0, 1_100], ['renewal', 1_000, 0]]);
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, f.payments.get('charge-2')!, later(February));
    assert.equal(Object.keys((await f.read()).billingAccount!.postpaidUsage!.receipts!).length, 2);
});

async function storageFixture(usageMinor = 0, smallAmountMinor = 400) {
    const f = await fixture({ usageMinor });
    const db = f.db.asDb();
    const draft = prepareOfferPublication({
        offers: [{ key: 'standard', name: 'Standard', description: '', features: [], interval: 'month', amountMinor: 1000, storageBytes: 100,
            weightedSeconds: 100, storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1', postpaid: true }],
        bindings: [{ key: 'standard', productId: offer.id }],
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
    assert.equal(requested.billingSettings.usage.storage, false);
    assert.deepEqual(requested.localBilling?.scheduledStorageAddon?.tier, f.small);

    await f.run(inside);
    await f.accrue(300, later(inside));
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_100, 1700]);
    const paid = await f.read();
    assert.equal(paid.storageAllocation, 100 + f.small.storageBytes);
    assert.equal(paid.billingSettings.usage.storage, false);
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

    await assert.rejects(f.select(null, null, later(February), March, null), /100 bytes at renewal/);
    assert.equal((await f.read()).localBilling?.scheduledStorageAddon, undefined);
    await mutateBillingAccount('owner', (_ledger, user) => {
        user.storageUsed = 99;
        user.uploadReservations = { pending: 2 };
    }, f.database);
    await assert.rejects(f.select(null, null, later(February), March, null), /recordings and pending uploads/);
    await mutateBillingAccount('owner', (_ledger, user) => { user.uploadReservations = { pending: 1 }; }, f.database);
    await f.select(null, null, later(February), March, null);
    assert.equal((await f.read()).storageAllocation, 100 + f.small.storageBytes);
    await reconcilePostpaidPayment(f.database, f.adapter, f.payments.get('charge-2')!, later(February));
    assert.equal((await f.read()).localBilling?.scheduledStorageAddon?.tier, null);
    await f.run(March);
    const removed = await f.read();
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_100, 1700, 1000]);
    assert.equal(removed.localBilling?.paidThrough?.storageAddon, undefined);
    assert.equal(removed.storageAllocation, 100);
    assert.equal(removed.storageUsed, 99);
    assert.equal(ensureLocalPeriod(removed.billingAccount!, removed.localBilling!, later(March)).allowance.storageBytes, 100);
    assert.deepEqual(Object.values(removed.billingAccount!.localUsage!.periods).map(period => period.allowance.storageBytes), [100, paid.storageAllocation, 100]);
});

test('a smaller pack must fit the archive, while the entire subscription can still be cancelled', async () => {
    const f = await storageFixture();
    await f.select(f.large.version);
    await f.run(February);
    await mutateBillingAccount('owner', (_ledger, user) => { user.storageUsed = f.small.storageBytes + 101; }, f.database);
    await assert.rejects(f.select(f.small.version, null, later(February), March), /recordings and pending uploads/);
    await withBillingLease(f.database, 'owner', (user, owner) => schedulePostpaidCancellation(f.database, user, owner, f.adapter, later(February)));
    const current = await f.read();
    assert.equal(current.localBilling?.cancelAtPeriodEnd, true);
    assert.equal(current.localBilling?.paidThrough?.storageAddon?.version, f.large.version);
    assert.equal(current.localBilling?.scheduledStorageAddon, undefined);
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

test('each crossing collects all earned cents and leaves only later usage for renewal', async () => {
    const f = await fixture({ usageMinor: 1_300 });
    await f.run(inside);
    await f.accrue(1_100, later(inside));
    await f.run(later(inside));
    await f.accrue(200, later(later(inside)));
    await f.run(later(later(inside)));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_300, 1_100]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(200));
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_300, 1_100, 1_200]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('fractional cents survive an interim collection and combine with the next delivery at renewal', async () => {
    const f = await fixture({ usageMinor: 1_225.75 });
    await f.run(inside);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_225]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(0.75));
    await f.accrue(0.25, later(inside));
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_225, 1_001]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('a due renewal includes all unclaimed usage and late or missed evidence never repeats an uncertain POST', async () => {
    const f = await fixture({ usageMinor: 1_100 });
    f.mode('lost');
    await f.run(February);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [2_100]);
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +February);
    await f.run(later(February), false);
    assert.equal(f.submissions.length, 1);
    assert.equal(+(await f.read()).localBilling!.paidThrough!.end, +March);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.pending, undefined);
});

test('previously submitted charges settle at the saved amount while new collection is paused', async (t) => {
    const quotes = [['Standard interim', 'standard', 1_100, 'threshold'], ['Founder interim', 'lifetime', 3_000, 'threshold'],
        ['Founder quarter-end', 'lifetime', 100, 'renewal']] as const;
    for (const [label, usagePlan, priorChargeMinor, kind] of quotes) {
        await t.test(label, async () => {
            const f = await fixture({ usagePlan, usageMinor: priorChargeMinor + 200 });
            if (kind === 'renewal') {
                await f.run(February);
                await f.run(March);
            }
            const { cycle, contractId, purchaseOperationId } = (await f.read()).billingAccount!.postpaidUsage!;
            const operationId = 'previous-threshold';
            const payment = externalReference(scope, 'payment', 'previous-charge');
            const startedAt = kind === 'renewal' ? April : inside;
            await f.db.collection('users').updateOne({ authSubject: 'owner' }, { $set: {
                'billingAccount.postpaidUsage.pending': { customer, offer, authorization, cycle, contractId, purchaseOperationId,
                    operationId, startedAt, kind, baseMinor: 0, usageMinor: priorChargeMinor, amountMinor: priorChargeMinor,
                    ...(kind === 'renewal' ? { nextCycle: { start: April, end: May } } : {}) },
                'billingAccount.postpaidUsage.nextCheckAt': later(startedAt),
            } });
            f.payments.set(payment.id, { payment, customer, authorization, kind: 'on_demand', status: 'succeeded',
                postpaidCorrelation: { operationId, purpose: 'charge' }, taxMinor: 40, netMinor: priorChargeMinor,
                total: { currency: 'USD', amountMinor: priorChargeMinor + 40 }, products: [], servicePeriods: [], reversals: 'none' });

            await f.run(later(startedAt), false);
            const settled = (await f.read()).billingAccount!.postpaidUsage!;
            assert.equal(settled.pending, undefined);
            assert.equal(settled.receipts?.[ledgerKey(operationId)]?.amountMinor, priorChargeMinor);
            assert.equal(settled.outstandingMicros, micros(200));
            assert.equal(f.submissions.length, 0);

            if (kind === 'renewal') assert.equal(+settled.cycle.end, +May);
            await f.run(kind === 'renewal' ? later(April) : later(February));
            assert.deepEqual(f.submissions.map(charge => charge.amountMinor), usagePlan === 'standard' ? [1_200] : []);
            if (usagePlan === 'lifetime') assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, micros(200));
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
    const f = await fixture({ usageMinor: 1_100 });
    await f.run(inside);
    await f.accrue(1_100, later(inside));
    const first = f.payments.get('charge-1')!;
    f.adapter.postpaid!.charge = async request => {
        f.payments.set(first.payment.id, { ...first, postpaidCorrelation: { operationId: request.operationId, purpose: 'charge' } });
        return first.payment;
    };
    await f.run(later(inside));
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(state.outstandingMicros, micros(1_100));
    assert.equal(Object.keys(state.receipts!).length, 1);
    assert.equal(state.issue, 'payment_unverified');
    assert.equal(state.pending?.payment?.id, first.payment.id);
});

test('a second provider payment for a settled operation holds later collection without mutating the original receipt', async () => {
    const f = await fixture({ usageMinor: 1_100 });
    await f.run(inside);
    await f.accrue(300, later(inside));
    const first = f.payments.get('charge-1')!;
    const conflictingPayment = externalReference(scope, 'payment', 'unmatched-charge');
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...first, payment: conflictingPayment }, later(inside));
    await f.run(February);
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_100]);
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
        const reserved = reserveLocalAudio(ledger, period, { id, consumedSeconds: 15, acceptedAt: inside, allowOverage: true, monthlyLimitMinor: 1_000, executionPolicy: {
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
    const f = await fixture({ usageMinor: 1_100 });
    f.mode('failed');
    await f.run(inside);
    await f.run(later(inside));
    assert.equal(f.submissions.length, 1);
    const failed = (await f.read()).billingAccount!.postpaidUsage!.pending!;
    assert.equal(failed.retryable, true);
    await assert.rejects(retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 1_101, later(inside)), /cannot be retried/);
    f.mode('succeeded');
    const result = await retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 1_100, later(inside));
    assert.notEqual(result.operationId, failed.operationId);
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [1_100, 1_100]);
    const end = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(end.outstandingMicros, 0);
    assert.equal(Object.values(end.failedAttempts!)[0].operationId, failed.operationId);
    assert.deepEqual(await retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', failed.operationId, 1_100, later(inside)),
        { operationId: result.operationId, status: 'paid' });
});

test('an out-of-order failed read cannot erase a pending dispute or authorize a replacement charge', async () => {
    const f = await fixture({ usageMinor: 1_100 });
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
    await assert.rejects(retryPostpaidCollection(f.db.asDb(), f.adapter, 'owner', state.pending!.operationId, 1_100, later(inside)), /cannot be retried/);
    assert.equal(f.submissions.length, 1);

    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, { ...stale, reversalDetails: [{ reference: dispute, status: 'cleared' }] }, later(inside));
    const resolved = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(resolved.issue, 'payment_failed');
    assert.equal(resolved.pending?.retryable, true);
});

test('an exact older refund restores only its usage once and blocks later admission', async () => {
    const f = await fixture({ usageMinor: 1_100 });
    await f.run(inside);
    await f.run(February);
    const old = f.payments.get('charge-1')!;
    const refunded: PaymentSnapshot = { ...old, reversals: 'full', reversalDetails: [{ status: 'reversed', full: true,
        reference: externalReference(scope, 'refund', 'refund-1'), amount: { currency: 'USD', amountMinor: 1_100 } }] };
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, refunded, later(February));
    await reconcilePostpaidPayment(f.db.asDb(), f.adapter, refunded, later(February));
    const saved = (await f.read()).billingAccount!.postpaidUsage!;
    assert.equal(saved.outstandingMicros, micros(1_100));
    assert.equal(saved.issue, 'payment_reversed');
    assert.throws(() => assertPostpaidAdmission(saved, 1, later(February)), /paused/);
});

test('a late historical reversal still finds its exact receipt after financial archive cutover', async () => {
    const f = await fixture({ usageMinor: 1_100, canceled: true });
    await f.run(inside);
    await f.accrue(300, later(inside));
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
        reference: externalReference(scope, 'refund', 'archive-refund'), amount: { currency: 'USD', amountMinor: 1_100 } }] }, later(closedAt));
    const archive = await f.db.collection('billing_deleted_accounts').findOne({ authSubject: 'owner' }) as unknown as typeof closed;
    assert.equal(Object.keys(archive.billingAccount!.postpaidUsage!.receipts!).length, 2);
    assert.equal(archive.billingAccount!.postpaidUsage!.outstandingMicros, micros(1_100));
    assert.equal((await settlements.findOne({ _id: 'owner' }))?.state, 'pending');
});

test('Founder admits new work until its $30 threshold, then settles one $30 charge', async () => {
    const f = await fixture({ usagePlan: 'lifetime', usageMinor: 2_999 });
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
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [3_000]);
    assert.equal(settled.outstandingMicros, 0);
    assert.doesNotThrow(() => assertPostpaidAdmission(settled, 1, inside));
    await f.run(February);
    assert.equal(f.submissions.length, 1);
});

test('Founder carries 99 cents past a quarter and waits for collection to resume for the next $1 invoice', async () => {
    const f = await fixture({ usagePlan: 'lifetime', usageMinor: 99 });
    for (const boundary of [February, March, April]) await f.run(boundary, false);
    assert.equal(f.submissions.length, 0);
    const carried = await f.read();
    assert.equal(carried.billingAccount!.postpaidUsage!.outstandingMicros, micros(99));
    assert.equal(+carried.billingAccount!.postpaidUsage!.cycle.end, +May);
    assert.deepEqual(carried.localBilling!.initialPayment, deposit);
    await f.accrue(1, later(April));
    await f.run(May);
    await f.run(June);
    await f.run(July, false);
    assert.equal(f.submissions.length, 0);
    await f.run(later(July));
    assert.deepEqual(f.submissions.map(charge => charge.amountMinor), [100]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('Founder leaves the cycle and carried balance intact when the mandate belongs to a different purchase', async t => {
    const f = await fixture({ usagePlan: 'lifetime', usageMinor: 1_099 });
    t.mock.method(f.adapter.postpaid!, 'retrieveAuthorization', async () => ({
        status: 'ready', authorization, customer, offer, operationId: 'different-setup', hasPaymentMethod: true,
    }));

    assert.deepEqual(await f.run(February, false), { checked: 0, failed: 1 });
    const state = (await f.read()).billingAccount!.postpaidUsage!;
    assert.deepEqual(state.cycle, { start: January, end: February });
    assert.equal(state.outstandingMicros, micros(1_099));
    assert.deepEqual(f.submissions, []);
});

test('final settlement keeps the $1 floor for Founder and recurring customers', async (t) => {
    for (const usagePlan of ['standard', 'lifetime'] as const) {
        await t.test(usagePlan, async () => {
            const small = await fixture({ usagePlan, usageMinor: 99, canceled: true });
            await small.run(February);
            assert.equal(small.submissions.length, 0);
            assert.deepEqual(small.revoked, [authorization.id]);
            assert.deepEqual((await small.read()).billingAccount!.postpaidUsage!.finalWriteOff, { micros: micros(99), at: February });

            const payable = await fixture({ usagePlan, usageMinor: 100, canceled: true });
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
    const f = await fixture({ usageMinor: 1_100 });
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

test('every tier reserves the whole batch before the trigger and collects only earned usage', async () => {
    for (const [usagePlan, trigger, ceiling] of [['standard', 1100, 1500], ['pro', 2100, 2500], ['lifetime', 3000, 3500]] as const) {
        const f = await fixture({ usagePlan });
        await mutateBillingAccount('owner', ledger => {
            const state = ledger.postpaidUsage!;
            const batch = micros(ceiling - trigger + 1);
            updatePostpaidUsage(state, { accrue: micros(trigger - 1), at: inside });
            assert.doesNotThrow(() => assertPostpaidAdmission(state, batch, inside));
            assert.throws(() => assertPostpaidAdmission(state, batch + 1, inside), /unpaid usage limit/);
            updatePostpaidUsage(state, { reserveDelta: batch, at: inside });
            assert.throws(() => assertPostpaidAdmission(state, 1, inside), /paused/);
            assert.equal(+state.nextCheckAt, +February);
            updatePostpaidUsage(state, { reserveDelta: -batch, accrue: batch, at: inside });
        }, f.db.asDb());
        await f.run(inside);
        await f.run(later(inside));
        assert.deepEqual(f.submissions.map(payment => payment.amountMinor), [ceiling]);
        const updated = (await f.read()).billingAccount!.postpaidUsage!;
        assert.equal(updated.outstandingMicros, 0);
        assert.equal(+updated.cycle.end, +February);
    }
});

test('Founder uses monthly windows, charges quarterly and keeps the original renewal day after early collection', async () => {
    const f = await fixture({ usagePlan: 'lifetime', usageMinor: 200 });
    for (const boundary of [February, March]) {
        await f.run(boundary);
        assert.equal(f.submissions.length, boundary === February ? 0 : 1);
        await mutateBillingAccount('owner', ledger => {
            updatePostpaidUsage(ledger.postpaidUsage!, { accrue: micros(boundary === February ? 3000 : 200), at: later(boundary) });
        }, f.db.asDb());
        if (boundary === February) {
            await f.run(later(boundary));
            assert.deepEqual(f.submissions.map(payment => payment.amountMinor), [3200]);
            assert.equal(+(await f.read()).billingAccount!.postpaidUsage!.cycle.end, +March);
        }
    }
    await f.run(April);
    assert.deepEqual(f.submissions.map(payment => payment.amountMinor), [3200, 200]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('10 GiB retained without new uploads earns 50 cents each month and settles once at quarter end', async () => {
    const f = await fixture({ usagePlan: 'lifetime' });
    const user = f.db.user();
    user.storageUsed = 10 * 1024 ** 3;
    user.billingSettings = { usage: { transcription: false, storage: true, monthlyLimitMinor: 50 } };
    for (const [month, boundary] of [January, February, March].entries()) {
        if (month) await f.run(boundary);
        await mutateBillingAccount('owner', (ledger, owner) => {
            openLocalBillingPeriod(ledger, owner, later(boundary));
            openLocalBillingPeriod(ledger, owner, later(boundary));
            assert.equal(ledger.postpaidUsage!.outstandingMicros, micros((month + 1) * 50));
        }, f.db.asDb());
    }
    assert.equal(f.submissions.length, 0);
    await f.run(April);
    assert.deepEqual(f.submissions.map(payment => payment.amountMinor), [150]);
    assert.equal((await f.read()).billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('500 GiB on Founder settles prior earned usage before the next monthly opening would exceed $35', async () => {
    const f = await fixture({ usagePlan: 'lifetime', usageMinor: 2500 });
    const user = f.db.user();
    user.storageUsed = 500 * 1024 ** 3;
    user.billingSettings = { usage: { transcription: false, storage: true, monthlyLimitMinor: 3000 } };
    await f.run(February);
    assert.deepEqual(f.submissions.map(payment => payment.amountMinor), [2500]);
    assert.equal(+(await f.read()).billingAccount!.postpaidUsage!.cycle.end, +March);
});

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { testProductIds, contractFixture, fixtureUsageTariffs, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import { AdminUsageEditSchema } from '@/lib/admin-validation';
import { checkTranscriptionAccess } from '@/lib/access-control-transcription';
import { getTranscriptionAllowanceReserved, getTranscriptionAllowanceUsed } from '@/lib/transcription/quota-policy';
import { currentLocalUsagePeriod } from '@/lib/billing/local-usage';
import { managedLaunchOfferDraft, prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { nextPostpaidCollection } from '@/lib/billing/postpaid-collection';
import { finalPostpaidChargeMinor } from '../../../shared/postpaid-terms';
import type { User } from '@/lib/db/types';
import { cancelUnsubmittedAudio, createTranscriptionReceipt, erasedUsageDeliveries, heldTranscriptionSeconds, releaseTranscriptionReservation,
    settleCanonicalTranscription, settleFailedTranscription, settleRemovedRecording, type TranscriptionReceipt } from './transcription-receipt';
import { completeLocalUploadUsage, reserveLocalUploadUsage } from './local-usage-ledger';
import { repairErasedUsageDelivery } from './erased-usage-delivery';
import { ledgerKey } from './account-ledger';
import { readUsageStatement } from './usage-statement';

function fixture(overrides: Partial<User> = {}) {
    const memory = new MemoryBillingDatabase();
    memory.collection('users').values.push({ ...userFixture({ transcriptionAllocation: 30, transcriptionUsed: 0, ...overrides }) });
    const db = memory.asDb();
    const create = (attemptId: string) => createTranscriptionReceipt(memory.user(), 'recording', attemptId, 'soniox', undefined, 15, 500, db);
    return { db, memory, create };
}

function useManagedPricing(t: TestContext, weights: Record<string, number> = { elevenlabs: 5 }) {
    const previous = {
        NEXT_PUBLIC_ENABLE_BILLING: process.env.NEXT_PUBLIC_ENABLE_BILLING,
        TRANSCRIPTION_PRICING_JSON: process.env.TRANSCRIPTION_PRICING_JSON,
    };
    t.after(() => {
        for (const [name, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    process.env.TRANSCRIPTION_PRICING_JSON = JSON.stringify(weights);
    return () => { delete process.env.TRANSCRIPTION_PRICING_JSON; };
}

for (const paid of [false, true]) test(`only the active ${paid ? 'paid' : 'trial'} recording attempt offsets a batch quota check`, async t => {
    useManagedPricing(t);
    const contract = contractFixture();
    const { memory, create, db } = fixture(paid ? { localBilling: contract, billingAccount: postpaidLedgerFixture(contract) } : {});
    const receipt = await create('first');
    assert.equal(heldTranscriptionSeconds(memory.user(), 'recording', 'first'), 15);
    assert.equal(heldTranscriptionSeconds(memory.user(), 'unrelated', 'first'), 0);
    assert.equal(heldTranscriptionSeconds(memory.user(), 'recording', 'different'), 0);
    await releaseTranscriptionReservation('owner', receipt, db);
    assert.equal(heldTranscriptionSeconds(memory.user(), 'recording', 'first'), 0);
});

for (const [provider, originalWeight] of [['elevenlabs', 5], ['gemini', 3]] as const) test(`a managed ${provider} receipt keeps its original weight when new receipts switch to 2×`, async t => {
    const switchToTwo = useManagedPricing(t, { [provider]: originalWeight });
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 0 } });
    const { db, memory } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const create = (attempt: string, duration = 15) => createTranscriptionReceipt(memory.user(), 'recording', attempt, provider, undefined, duration, 500, db);

    const original = await create('original');
    assert.equal(original.multiplier, originalWeight);
    assert.equal(original.consumedSeconds, 15 * originalWeight);
    assert.equal(original.retailMicros, 2500 * originalWeight);

    switchToTwo();
    assert.deepEqual(await create('original'), original);
    await assert.rejects(create('original', 16), /Accepted transcription identity changed/);
    const next = await create('next');
    assert.equal(next.multiplier, 2);
    assert.equal(next.consumedSeconds, 30);
    assert.equal(next.retailMicros, 5000);
    assert.equal(next.retailMicros / 2, original.retailMicros / originalWeight);
    await settleCanonicalTranscription('owner', { ...original, readyAt: new Date() }, db);
    assert.equal(memory.user().billingAccount!.receipts[ledgerKey(original.id)].chargedMicros, original.retailMicros);
    assert.equal(memory.user().billingAccount!.postpaidUsage!.reservedMicros, next.retailMicros);
});

for (const funding of ['included', 'postpaid']) test(`interrupted ${funding} acceptance preserves its original weight`, async t => {
    const switchToTwo = useManagedPricing(t);
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 0 } });
    const { db, memory } = fixture(funding === 'postpaid'
        ? { localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } }, billingAccount: postpaidLedgerFixture(contract) }
        : { transcriptionAllocation: 75 });
    const create = () => createTranscriptionReceipt(memory.user(), 'recording', 'interrupted', 'elevenlabs', undefined, 15, 500, db);
    const publish = t.mock.method(memory.collection('billing_provider_attempts'), 'updateOne', async () => { throw new Error('Interrupted receipt write'); });
    await assert.rejects(create(), /Interrupted receipt write/);
    publish.mock.restore();

    switchToTwo();
    const receipt = await create();
    assert.equal(receipt.multiplier, 5);
    assert.equal(receipt.consumedSeconds, 75);
    assert.equal(receipt.retailMicros, funding === 'postpaid' ? 12500 : 0);
});

test('trial reservations atomically enforce included quota and settle a delivery only once', async () => {
    const { db, memory, create } = fixture();
    const attempts = await Promise.allSettled(['first', 'second', 'third'].map(create));
    const receipts = attempts.flatMap(attempt => attempt.status === 'fulfilled' ? [attempt.value] : []);
    assert.equal(receipts.length, 2);
    assert.ok(attempts.some(attempt => attempt.status === 'rejected' && /quota is exhausted/.test(String(attempt.reason))));
    await Promise.all(receipts.flatMap(receipt => [settleCanonicalTranscription('owner', receipt, db), settleCanonicalTranscription('owner', receipt, db)]));
    assert.equal(memory.user().transcriptionUsed, 30);
    assert.equal(Object.keys(memory.user().billingAccount!.receipts).length, 2);
    assert.deepEqual(memory.user().billingAccount!.includedAudio, {});
});

test('grants keep their cap and Internal access supports explicitly unlimited included work', async () => {
    const grant = { source: 'admin' as const, grantedAt: new Date() };
    const custom = fixture({ planKey: 'custom', billingEntitlement: grant, transcriptionAllocation: 0 });
    await assert.rejects(custom.create('capped'), /quota is exhausted/);
    const internal = fixture({ planKey: 'internal', billingEntitlement: grant, transcriptionAllocation: 0 });
    const receipt = await internal.create('included');
    assert.equal(receipt.executionPolicy.fundingSource, 'internal');
    await settleCanonicalTranscription('owner', receipt, internal.db);
    assert.equal(internal.memory.user().transcriptionUsed, 15);
    internal.memory.user().billingReview = { reason: 'payment_dispute', createdAt: new Date() };
    await assert.rejects(internal.create('review'), /entitlement changed/);
});

test('a finite recurring grant renews minutes once and a late delivery counts only in its accepted month', async t => {
    useManagedPricing(t);
    const grantedAt = new Date('2028-01-31T10:00:00Z');
    const february = new Date('2028-02-29T10:00:00Z');
    t.mock.timers.enable({ apis: ['Date'], now: new Date(+february - 1) });
    const { db, memory, create } = fixture({ planKey: 'standard', storageUsed: 500,
        billingEntitlement: { source: 'admin', grantedAt }, grantTranscriptionStart: grantedAt });
    const first = await create('first');
    await settleCanonicalTranscription('owner', first, db);
    const pending = await create('late');
    await assert.rejects(create('blocked'), /quota is exhausted/);
    assert.equal(getTranscriptionAllowanceReserved(memory.user()), 15);
    t.mock.timers.tick(1);
    assert.equal(checkTranscriptionAccess(memory.user(), 30).allowed, true);
    assert.equal(getTranscriptionAllowanceReserved(memory.user()), 0);
    assert.equal(heldTranscriptionSeconds(memory.user(), 'recording', 'late'), 0);
    const attempts = await Promise.allSettled(['feb-one', 'feb-two', 'feb-three'].map(create));
    const receipts = attempts.flatMap(attempt => attempt.status === 'fulfilled' ? [attempt.value] : []);
    assert.equal(receipts.length, 2);
    assert.deepEqual(memory.user().grantTranscriptionStart, february);
    await Promise.all([pending, pending, ...receipts].map(receipt => settleCanonicalTranscription('owner', receipt, db)));
    assert.equal(Object.keys(memory.user().billingAccount!.receipts).length, 4);
    assert.equal(memory.user().transcriptionUsed, 30);
    assert.equal(memory.user().storageUsed, 500);
    assert.equal(memory.user().billingAccount?.postpaidUsage, undefined);
    assert.equal(checkTranscriptionAccess(memory.user(), 1).allowed, false);
});

test('a cancelled admission releases its included quota and cannot be admitted afterward', async () => {
    const { db, memory, create } = fixture({ transcriptionAllocation: 15 });
    const receipt = await create('first');
    await cancelUnsubmittedAudio('owner', 'recording', 'first', db);
    await assert.rejects(settleCanonicalTranscription('owner', receipt, db), /reservation is unavailable/);
    const replacement = await create('replacement');
    await releaseTranscriptionReservation('owner', replacement, db);
    await cancelUnsubmittedAudio('owner', 'recording', 'never-admitted', db);
    await assert.rejects(create('never-admitted'), /settled or been released/);
    assert.equal(memory.user().transcriptionUsed, 0);
});

test('settling accepted trial work after Dodo activation leaves the new paid quota untouched', async () => {
    const { db, memory, create } = fixture();
    const receipt = await create('trial');
    const contract = contractFixture();
    Object.assign(memory.user(), { localBilling: contract,
        billingEntitlement: { source: 'subscription', grantedAt: new Date(), reference: contract.contractId } });
    await settleCanonicalTranscription('owner', receipt, db);
    assert.equal(memory.user().transcriptionUsed, 0);
    assert.equal(Object.keys(memory.user().billingAccount!.receipts).length, 1);
});

test('postpaid transcription and storage each accrue on successful delivery', async () => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 15 } });
    const { db, memory } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const receipt = await createTranscriptionReceipt(memory.user(), 'recording', 'postpaid', 'soniox', undefined, 45, 500, db);
    assert.equal(receipt.includedSeconds, 15);
    assert.equal(receipt.retailMicros, 5000);
    const readyAt = new Date();
    await Promise.all([settleCanonicalTranscription('owner', { ...receipt, readyAt }, db), settleCanonicalTranscription('owner', { ...receipt, readyAt }, db)]);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.outstandingMicros, 5000);
    await reserveLocalUploadUsage('owner', 'upload-one', 10, readyAt, db);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.reservedMicros, 200);
    await completeLocalUploadUsage('owner', 'upload-one', 10, 0, readyAt, db);
    await completeLocalUploadUsage('owner', 'upload-one', 10, 0, readyAt, db);
    const account = memory.user().billingAccount!;
    assert.equal(account.postpaidUsage?.reservedMicros, 0);
    assert.equal(account.postpaidUsage?.outstandingMicros, 5200);
    memory.user().billingSettings = { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } };
    await assert.rejects(createTranscriptionReceipt(memory.user(), 'other-recording', 'unapproved', 'soniox', undefined, 15, 500, db), /allowance is exhausted/);
});

test('a removed recording keeps one verified delivery through a settlement failure and an erased account', async t => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 0 } });
    const { db, memory, create } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const receipt = await create('removed'), deliveryId = ledgerKey(receipt.id);
    assert.equal(receipt.readyAt, undefined);
    assert.equal(await settleRemovedRecording('owner', 'recording', 'soniox', 'unknown', true, db), false);
    assert.equal(await erasedUsageDeliveries(db).countDocuments(), 0);
    const archive = memory.collection('billing_deleted_accounts');
    await archive.insertOne({ ...memory.user(), disabled: true });
    memory.collection('users').values.length = 0;
    const read = async () => (await db.collection<User>('billing_deleted_accounts').findOne({ authSubject: 'owner' }))!;

    const interrupted = t.mock.method(archive, 'updateOne', async () => { throw new Error('Interrupted ledger write'); });
    await assert.rejects(settleRemovedRecording('owner', 'recording', 'soniox', 'removed', true, db), /Interrupted ledger write/);
    interrupted.mock.restore();
    const recorded = await erasedUsageDeliveries(db).findOne({ _id: deliveryId });
    assert.ok(recorded?.readyAt instanceof Date);
    assert.equal(recorded.settledAt, undefined);
    assert.equal((await read()).billingAccount?.postpaidUsage?.reservedMicros, receipt.retailMicros);

    const [repair] = await Promise.all([
        repairErasedUsageDelivery(db),
        settleRemovedRecording('owner', 'recording', 'soniox', 'removed', true, db),
    ]);
    assert.equal(repair.failed, 0);
    assert.equal(await settleRemovedRecording('owner', 'recording', 'soniox', 'removed', true, db), true);
    const settled = await erasedUsageDeliveries(db).findOne({ _id: deliveryId });
    assert.deepEqual(settled?.readyAt, recorded.readyAt);
    assert.ok(settled?.settledAt instanceof Date);
    assert.equal(await erasedUsageDeliveries(db).countDocuments(), 1);
    const ledger = (await read()).billingAccount!;
    assert.equal(ledger.postpaidUsage?.reservedMicros, 0);
    assert.equal(ledger.postpaidUsage?.outstandingMicros, receipt.retailMicros);
    assert.deepEqual(Object.keys(ledger.receipts), [deliveryId]);
});

test('a failed callback for a removed recording releases its reservation without earning usage', async () => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 0 } });
    const { db, memory, create } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    await create('failed-removed');
    assert.equal(await settleRemovedRecording('owner', 'recording', 'soniox', 'failed-removed', false, db), true);
    assert.equal(await settleRemovedRecording('owner', 'recording', 'soniox', 'failed-removed', false, db), true);
    assert.equal(await erasedUsageDeliveries(db).countDocuments(), 0);
    const ledger = memory.user().billingAccount!;
    assert.equal(ledger.postpaidUsage?.reservedMicros, 0);
    assert.equal(ledger.postpaidUsage?.outstandingMicros, 0);
});

test('available time excludes active included holds without reporting them as consumed', async t => {
    useManagedPricing(t);
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 15 } });
    for (const params of [{ transcriptionAllocation: 15 }, { localBilling: contract, billingAccount: postpaidLedgerFixture(contract) }]) {
        const { db, memory, create } = fixture(params);
        const first = await create('first');
        assert.equal(getTranscriptionAllowanceUsed(memory.user()), 0);
        assert.equal(getTranscriptionAllowanceReserved(memory.user()), 15);
        assert.equal(checkTranscriptionAccess(memory.user(), 15).allowed, false);
        await releaseTranscriptionReservation('owner', first, db);
        assert.equal(checkTranscriptionAccess(memory.user(), 15).allowed, true);
    }
});

test('a released hold reduces pending exposure and only delivered work can turn it into overage', async () => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 30 } });
    const { memory, db, create } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const first = await create('first');
    const pending = await create('still-pending');
    const overage = await createTranscriptionReceipt(memory.user(), 'recording', 'overage', 'soniox', undefined, 30, 500, db);
    assert.equal(overage.retailMicros, 5000);
    await releaseTranscriptionReservation('owner', first, db);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.reservedMicros, 2500);
    assert.equal(heldTranscriptionSeconds(memory.user(), 'recording', 'overage'), 30);
    assert.equal(getTranscriptionAllowanceReserved(memory.user()), 30);
    const delivery = { ...overage, readyAt: new Date() };
    await settleCanonicalTranscription('owner', delivery, db);
    await settleCanonicalTranscription('owner', delivery, db);
    assert.equal(getTranscriptionAllowanceUsed(memory.user()), 30);
    assert.equal(getTranscriptionAllowanceReserved(memory.user()), 0);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.reservedMicros, 2500);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.outstandingMicros, 0);
    await settleCanonicalTranscription('owner', { ...pending, readyAt: new Date() }, db);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.reservedMicros, 0);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.outstandingMicros, 2500);
    assert.equal(memory.user().billingAccount?.receipts[ledgerKey(pending.id)].chargedMicros, 0);
    assert.equal(memory.user().billingAccount?.receipts[ledgerKey(overage.id)].chargedMicros, 2500);
});

test('managed overage and threshold collection depend only on successful weighted deliveries', async t => {
    useManagedPricing(t)();
    const { offers } = prepareOfferPublication(managedLaunchOfferDraft(testProductIds), {
        provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test',
    });
    for (const plan of ['standard', 'pro']) for (const [provider, weight] of [['soniox', 1], ['elevenlabs', 2], ['gemini', 2]] as const) {
        const offer = offers.find(item => item.planKey === plan)!;
        const contract = contractFixture({ allowance: offer.allowance, tariffs: offer.tariffs,
            terms: { ...contractFixture().terms, planKey: plan, price: offer.price, catalogVersion: offer.catalogVersion } });
        const weightedMinutes = provider === 'gemini' ? 30 * weight : 240;
        const price = weightedMinutes * (plan === 'standard' ? 50_000 : 40_000);
        for (const bothSucceed of [false, true]) for (const overageFirst of [false, true]) {
            const { db, memory } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
                billingAccount: postpaidLedgerFixture(contract) });
            const accept = (id: string, minutes: number, source = 'soniox') =>
                createTranscriptionReceipt(memory.user(), id, id, source, undefined, minutes * 60, 500, db);
            const deliver = (receipt: TranscriptionReceipt) =>
                settleCanonicalTranscription('owner', { ...receipt, readyAt: new Date() }, db);
            for (let left = offer.allowance.transcriptionSeconds / 60 - weightedMinutes; left > 0; left -= 250) {
                await deliver(await accept('prior-' + left, Math.min(left, 250)));
            }
            const included = await accept('included', weightedMinutes);
            const extra = await accept('extra', weightedMinutes / weight, provider);
            assert.equal(extra.multiplier, weight);
            assert.equal(extra.retailMicros, price);
            const resolveFirst = () => bothSucceed ? deliver(included) : settleFailedTranscription('owner', included, db, 'failed');
            if (overageFirst) {
                await Promise.all([deliver(extra), deliver(extra)]);
                const state = memory.user().billingAccount!.postpaidUsage!;
                assert.equal(state.reservedMicros, price);
                assert.equal(state.outstandingMicros, 0);
                assert.equal(nextPostpaidCollection(state, new Date(), false), undefined);
                await resolveFirst();
            } else {
                await resolveFirst();
                await deliver(extra);
            }
            const account = memory.user().billingAccount!, state = account.postpaidUsage!;
            const period = currentLocalUsagePeriod(account, contract)!;
            assert.equal(period.includedSeconds, offer.allowance.transcriptionSeconds);
            assert.equal(period.consumedSeconds, period.includedSeconds + (bothSucceed ? weightedMinutes * 60 : 0));
            assert.equal(state.reservedMicros, 0);
            assert.equal(state.outstandingMicros, bothSucceed ? price : 0);
            assert.equal(nextPostpaidCollection(state, new Date(), false)?.kind,
                bothSucceed && price >= (plan === 'standard' ? 11_000_000 : 21_000_000) ? 'threshold' : undefined);
            const billed = account.receipts[ledgerKey(extra.id)];
            assert.equal(billed.chargedMicros, state.outstandingMicros);
            assert.equal(billed.includedSeconds, bothSucceed ? 0 : extra.consumedSeconds);
            assert.equal(account.receipts[ledgerKey(included.id)]?.chargedMicros, bothSucceed ? 0 : undefined);
            if (plan === 'pro' && bothSucceed && weightedMinutes === 240) {
                await deliver(await accept('cross-pro-threshold', 300));
                const charge = nextPostpaidCollection(memory.user().billingAccount!.postpaidUsage!, new Date(), false);
                assert.ok(charge?.kind === 'threshold');
                assert.equal(charge.amountMinor, 2160);
            }
        }
    }
});

test('partial excess stays itemized through duplicate callbacks, cancellation and a period change', async () => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 30 } });
    const { memory, db, create } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const first = await create('first');
    await create('cancel');
    const extra = await createTranscriptionReceipt(memory.user(), 'recording', 'extra', 'soniox', undefined, 45, 500, db);
    const delivery = { ...extra, readyAt: new Date() };
    await settleCanonicalTranscription('owner', delivery, db);
    await settleFailedTranscription('owner', extra, db, 'failed');
    const initial = await readUsageStatement(db, memory.user());
    assert.equal(initial.reservedMicros, 5000);
    assert.equal(initial.outstandingMicros, 2500);
    assert.equal(initial.entries.length, 1);
    assert.equal(initial.entries[0].amountMicros, 2500);
    memory.user().localBilling!.usageAnchorAt = new Date(Date.now() - 1_000);
    await create('next-period');
    await Promise.all([
        cancelUnsubmittedAudio('owner', 'recording', 'cancel', db),
        settleCanonicalTranscription('owner', { ...first, readyAt: new Date() }, db),
        settleCanonicalTranscription('owner', delivery, db),
    ]);
    const account = memory.user().billingAccount!, settled = account.receipts[ledgerKey(extra.id)];
    assert.equal(memory.user().transcriptionUsed, 0);
    assert.equal(getTranscriptionAllowanceReserved(memory.user()), 15);
    assert.equal(settled.includedSeconds, 15);
    assert.equal(settled.chargedMicros, 5000);
    assert.equal(account.localUsage!.periods[extra.localUsage!.periodId].transcription.quantity, 2);
    const final = await readUsageStatement(db, memory.user());
    assert.equal(final.reservedMicros, 0);
    assert.equal(final.outstandingMicros, 5000);
    assert.equal(final.entries.length, 1);
    assert.equal(final.entries[0].id, initial.entries[0].id);
    assert.equal(final.entries[0].amountMicros, 5000);
});

test('an interrupted admission resumes its quoted weight and price after its live hold was reduced', async t => {
    const switchToTwo = useManagedPricing(t);
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 75 } });
    const { memory, db } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const accept = (id: string) => createTranscriptionReceipt(memory.user(), 'recording', id, 'elevenlabs', undefined, 15, 500, db);
    const first = await accept('earlier');
    const publish = t.mock.method(memory.collection('billing_provider_attempts'), 'updateOne', async () => { throw new Error('Interrupted'); });
    await assert.rejects(accept('interrupted'), /Interrupted/);
    publish.mock.restore();
    switchToTwo();
    await releaseTranscriptionReservation('owner', first, db);
    memory.user().billingSettings = { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } };
    const resumed = await accept('interrupted');
    assert.equal(resumed.multiplier, 5);
    assert.equal(resumed.includedSeconds, 0);
    assert.equal(resumed.retailMicros, 12500);
    assert.equal(memory.user().billingAccount!.postpaidUsage!.reservedMicros, 0);
    await settleCanonicalTranscription('owner', { ...resumed, readyAt: new Date() }, db);
    const account = memory.user().billingAccount!;
    assert.equal(account.receipts[ledgerKey(resumed.id)].includedSeconds, 75);
    assert.equal(account.postpaidUsage!.outstandingMicros, 0);
});

test('custom included seconds spanning multiple deliveries round a partial block only once', async () => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 35 } });
    const { memory, db, create } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const longer = (id: string) => createTranscriptionReceipt(memory.user(), 'recording', id, 'soniox', undefined, 30, 500, db);
    const first = await longer('first'), partial = await create('partial'), third = await create('third'), fourth = await longer('fourth');
    for (const receipt of [third, fourth, partial]) await settleCanonicalTranscription('owner', { ...receipt, readyAt: new Date() }, db);
    await releaseTranscriptionReservation('owner', first, db);
    const account = memory.user().billingAccount!;
    assert.equal(account.postpaidUsage!.outstandingMicros, 5000);
    assert.equal(account.postpaidUsage!.reservedMicros, 0);
    assert.equal(Object.values(account.receipts).reduce((sum, row) => sum + row.includedSeconds, 0), 35);
});

test('a split delivery uses the shared fraction of a microdollar only once', async () => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 30 },
        tariffs: fixtureUsageTariffs('recurring', 'test-offer', { transcription: '0.25005' }) });
    const { memory, db, create } = fixture({ localBilling: contract, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } },
        billingAccount: postpaidLedgerFixture(contract) });
    const first = await create('first'), second = await create('second');
    const split = await createTranscriptionReceipt(memory.user(), 'recording', 'split', 'soniox', undefined, 30, 500, db);
    const half = await create('half'), secondHalf = await create('second-half');
    for (const receipt of [split, half, first, secondHalf, second]) {
        await settleCanonicalTranscription('owner', { ...receipt, readyAt: new Date() }, db);
    }
    const account = memory.user().billingAccount!;
    assert.equal(split.retailMicros, 5001);
    assert.equal(account.receipts[ledgerKey(split.id)].chargedMicros, split.retailMicros);
    assert.equal(account.postpaidUsage!.outstandingMicros, 10002);
    assert.equal(account.postpaidUsage!.reservedMicros, 0);
});

test('final usage estimate waives only subminimum balances', () => {
    assert.equal(finalPostpaidChargeMinor(99), 0);
    assert.equal(finalPostpaidChargeMinor(100), 100);
});

test('an integer usage correction leaves the next recording settleable exactly once', async () => {
    const { db, memory, create } = fixture({ transcriptionAllocation: 600, transcriptionUsed: 45 });
    const edit = AdminUsageEditSchema.parse({ transcriptionUsed: { expected: 45, value: 5 } }).transcriptionUsed!;
    await db.collection('users').updateOne({ authSubject: 'owner', transcriptionUsed: edit.expected }, { $set: { transcriptionUsed: edit.value } });
    const receipt = await create('after-admin-edit');
    await settleCanonicalTranscription('owner', receipt, db);
    await settleCanonicalTranscription('owner', receipt, db);
    assert.equal(memory.user().transcriptionUsed, 20);
    assert.deepEqual(memory.user().billingAccount!.includedAudio, {});
});

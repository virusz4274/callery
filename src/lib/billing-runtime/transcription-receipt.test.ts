import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { contractFixture, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import { AdminUsageEditSchema } from '@/lib/admin-validation';
import { checkTranscriptionAccess } from '@/lib/access-control-transcription';
import { getTranscriptionAllowanceReserved, getTranscriptionAllowanceUsed } from '@/lib/transcription/quota-policy';
import { finalPostpaidChargeMinor } from '../../../shared/postpaid-terms';
import type { User } from '@/lib/db/types';
import { cancelUnsubmittedAudio, createTranscriptionReceipt, erasedUsageDeliveries, heldTranscriptionSeconds, releaseTranscriptionReservation,
    settleCanonicalTranscription, settleRemovedRecording } from './transcription-receipt';
import { completeLocalUploadUsage, reserveLocalUploadUsage } from './local-usage-ledger';
import { repairErasedUsageDelivery } from './erased-usage-delivery';
import { ledgerKey } from './account-ledger';

function fixture(overrides: Partial<User> = {}) {
    const memory = new MemoryBillingDatabase();
    memory.collection('users').values.push({ ...userFixture({ transcriptionAllocation: 30, transcriptionUsed: 0, ...overrides }) });
    const db = memory.asDb();
    const create = (attemptId: string) => createTranscriptionReceipt(memory.user(), 'recording', attemptId, 'soniox', undefined, 15, 500, db);
    return { db, memory, create };
}

function useManagedPricing(t: TestContext) {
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
    process.env.TRANSCRIPTION_PRICING_JSON = '{"elevenlabs":5}';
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

test('a managed ElevenLabs receipt keeps its original weight when new receipts switch to 2×', async t => {
    const switchToTwo = useManagedPricing(t);
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 0 } });
    const { db, memory } = fixture({ localBilling: contract, billingSettings: { allowOverage: true },
        billingAccount: postpaidLedgerFixture(contract) });
    const create = (attempt: string, duration = 15) => createTranscriptionReceipt(memory.user(), 'recording', attempt, 'elevenlabs', undefined, duration, 500, db);

    const original = await create('original');
    assert.equal(original.multiplier, 5);
    assert.equal(original.consumedSeconds, 75);
    assert.equal(original.retailMicros, 12500);

    switchToTwo();
    assert.deepEqual(await create('original'), original);
    await assert.rejects(create('original', 16), /Accepted transcription identity changed/);
    const next = await create('next');
    assert.equal(next.multiplier, 2);
    assert.equal(next.consumedSeconds, 30);
    assert.equal(next.retailMicros, 5000);
    assert.equal(next.retailMicros / 2, original.retailMicros / 5);
});

for (const funding of ['included', 'postpaid']) test(`interrupted ${funding} acceptance preserves its original weight`, async t => {
    const switchToTwo = useManagedPricing(t);
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 0 } });
    const { db, memory } = fixture(funding === 'postpaid'
        ? { localBilling: contract, billingSettings: { allowOverage: true }, billingAccount: postpaidLedgerFixture(contract) }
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
    const { db, memory } = fixture({ localBilling: contract, billingSettings: { allowOverage: true },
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
    memory.user().billingSettings.allowOverage = false;
    await assert.rejects(createTranscriptionReceipt(memory.user(), 'other-recording', 'unapproved', 'soniox', undefined, 15, 500, db), /allowance is exhausted/);
});

test('a removed recording keeps one verified delivery through a settlement failure and an erased account', async t => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 0 } });
    const { db, memory, create } = fixture({ localBilling: contract, billingSettings: { allowOverage: true },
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
    const { db, memory, create } = fixture({ localBilling: contract, billingSettings: { allowOverage: true },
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

test('settlement consumes newly freed included time without taking another reservation', async () => {
    const contract = contractFixture({ allowance: { storageBytes: 100, transcriptionSeconds: 30 } });
    const { memory, db, create } = fixture({ localBilling: contract, billingSettings: { allowOverage: true },
        billingAccount: postpaidLedgerFixture(contract) });
    const first = await create('first');
    await create('still-pending');
    const overage = await createTranscriptionReceipt(memory.user(), 'recording', 'overage', 'soniox', undefined, 30, 500, db);
    assert.equal(overage.retailMicros, 5000);
    await releaseTranscriptionReservation('owner', first, db);
    const delivery = { ...overage, readyAt: new Date() };
    await settleCanonicalTranscription('owner', delivery, db);
    await settleCanonicalTranscription('owner', delivery, db);
    assert.equal(getTranscriptionAllowanceUsed(memory.user()), 15);
    assert.equal(getTranscriptionAllowanceReserved(memory.user()), 15);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.reservedMicros, 0);
    assert.equal(memory.user().billingAccount?.postpaidUsage?.outstandingMicros, 2500);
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

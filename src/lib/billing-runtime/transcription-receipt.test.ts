import assert from 'node:assert/strict';
import test from 'node:test';
import { contractFixture, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import type { User } from '@/lib/db/types';
import { cancelUnsubmittedAudio, createTranscriptionReceipt, releaseTranscriptionReservation, settleCanonicalTranscription } from './transcription-receipt';
import { completeLocalUploadUsage, reserveLocalUploadUsage } from './local-usage-ledger';

function fixture(overrides: Partial<User> = {}) {
    const memory = new MemoryBillingDatabase();
    memory.collection('users').values.push({ ...userFixture({ transcriptionAllocation: 30, transcriptionUsed: 0, ...overrides }) });
    const db = memory.asDb();
    const create = (attemptId: string) => createTranscriptionReceipt(memory.user(), 'recording', attemptId, 'soniox', undefined, 15, 500, db);
    return { db, memory, create };
}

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

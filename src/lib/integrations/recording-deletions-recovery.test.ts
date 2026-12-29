import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { withBillingLease } from '@/lib/billing-runtime/account-lock';
import type { Recording } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { contractFixture, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import { IntegrationCollections } from './database';
import { claimUncoveredRecordings, deleteSelectedRecording, processRecordingDeletions, requestRecordingDeletion } from './recording-deletions';
import { ingestionStorage } from './storage';
import type { ApiActor } from './tokens';
import { processUploadMaintenance } from './worker';

function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const now = new Date(Date.now() - 1_000);
    const localBilling = contractFixture({ activatedAt: new Date(+now - 86_400_000) });
    const user = userFixture({ planKey: localBilling.terms.planKey, localBilling,
        billingAccount: postpaidLedgerFixture(localBilling, now),
        billingEntitlement: { source: 'subscription', reference: localBilling.contractId, grantedAt: localBilling.activatedAt },
        billingSettings: { usage: { storage: true, transcription: false, monthlyLimitMinor: 1 } },
        totalRecordings: 3, storageUsed: 150, storageAllocation: 100, totalDuration: 30 });
    const subject = user.authSubject;
    memory.collection(Collections.USERS).values.push({ ...user });
    const recordings = memory.collection(Collections.RECORDINGS);
    const files = [20, 30, 100].map(fileSize => ({ _id: new ObjectId(), fileSize }));
    recordings.values.push(...files.map(file => ({ ...file, authSubject: subject, transcriptionStatus: 'completed',
        duration: 10, r2Key: file._id.toHexString() })));
    const claim = (selection = files.slice(0, 2)) => withBillingLease(db, subject, () => claimUncoveredRecordings(db, subject, selection, now));
    const intent = (index: number) => recordings.values[index].apiDeletion as Recording['apiDeletion'];
    return { db, memory, recordings, now, files, claim, intent, subject };
}

test('storage recovery only commits the chosen files, once, without erasing under the account lease', async t => {
    const { memory, recordings, now, claim, intent } = fixture();
    const remove = t.mock.method(ingestionStorage, 'remove', async () => {});
    recordings.values.push({ _id: new ObjectId(), authSubject: 'another-account', apiDeletion: { retryAt: now } });
    assert.equal(await claim(), 2);
    const audits = [intent(0)!, intent(1)!];
    for (const audit of audits) {
        assert.ok(audit.auditId instanceof ObjectId);
        assert.deepEqual(audit, { channel: 'storage-recovery', actorId: 'system', actorEmail: '', auditId: audit.auditId,
            requestedAt: now, storageStartedAt: now, retryAt: now });
    }
    assert.ok(!audits[0].auditId.equals(audits[1].auditId));
    assert.equal(await claim(), 0);
    assert.deepEqual([intent(0), intent(1)], audits);
    assert.equal(intent(2), undefined);
    assert.equal(remove.mock.callCount(), 0);
    assert.equal(memory.user().storageUsed, 150);
    assert.equal(memory.collection(Collections.ADMIN_LOGS).values.length, 0);
});

test('an invalid selection, competing deletion, unfinished upload or active work defers the entire selection', async () => {
    for (const change of [
        { authSubject: 'another-account' }, { fileSize: 31 }, { apiDeletion: { channel: 'browser' } },
        { transcriptionStatus: 'processing' }, { processingStatus: { state: 'running' } },
        { transcriptionQueuedJobId: 'queued' }, { transcriptionCompletionPending: { jobId: 'submitted' } },
        { processingLease: { kind: 'processing', until: new Date(0) } },
        { processingLease: { kind: 'edit', until: new Date(Date.now() + 60_000) } },
    ]) {
        const { recordings, claim, intent } = fixture();
        Object.assign(recordings.values[1], change);
        assert.equal(await claim(), 0);
        assert.equal(intent(0), undefined);
    }

    const { memory, recordings, claim, intent, files, subject } = fixture();
    assert.equal(await claim([files[0], files[0]]), 0);
    assert.equal(await claim([{ ...files[0], fileSize: -1 }]), 0);
    assert.equal(await claim([...files.slice(0, 2), { _id: new ObjectId(), fileSize: 1 }]), 0);
    recordings.values[2].apiDeletion = { channel: 'retention' };
    assert.equal(await claim(), 0);
    delete recordings.values[2].apiDeletion;
    recordings.values[1].ingestionId = 'fixture-session';
    const sessions = memory.collection(IntegrationCollections.uploads);
    sessions.values.push({ _id: 'fixture-session', state: 'finalizing' });
    assert.equal(await claim(), 0);
    sessions.values[0].state = 'completed';
    const jobs = memory.collection(IntegrationCollections.jobs);
    jobs.values.push({ owner: subject, recordingId: files[1]._id.toHexString(), state: 'submitted' });
    assert.equal(await claim(), 0);
    assert.equal(intent(0), undefined);
    jobs.values[0].state = 'completed';
    assert.equal(await claim(), 2);
});

test('a processing lease acquired during a batch stops later claims in the original order', async () => {
    const { recordings, claim, files, intent } = fixture();
    const update = recordings.updateOne.bind(recordings);
    recordings.updateOne = async (filter, mutation, options) => {
        if (files[0]._id.equals(filter._id as ObjectId)) recordings.values[0].processingLease = { kind: 'processing' };
        return update(filter, mutation, options);
    };
    assert.equal(await claim([files[1], files[0], files[2]]), 1);
    assert.equal(intent(1)?.channel, 'storage-recovery');
    assert.equal(intent(0), undefined);
    assert.equal(intent(2), undefined);
});

test('browser, retention and API requests cannot change the keep set during selection or committed removal', async t => {
    const { memory, db, subject, now, files, recordings, claim, intent } = fixture();
    const remove = t.mock.method(ingestionStorage, 'remove', async () => {});
    const user = memory.user();
    user.storageRecovery = { contractId: user.localBilling!.contractId, startedAt: new Date(0), purgeAt: now, warnings: [0, 23, 29] };
    user.storageSettings.deletionPolicy = '3m';
    recordings.values[2].recordedAt = new Date(0);
    const actor: ApiActor = { user, principal: { kind: 'api-key', owner: subject, connectionId: 'fixture-client',
        credentialId: 'fixture-key', scopes: ['recordings:delete'], issuedAt: now, expiresAt: null } };
    const id = files[2]._id.toHexString();
    const recording = { _id: files[2]._id, authSubject: subject, r2Key: id };
    const blocked = async () => {
        await assert.rejects(requestRecordingDeletion(actor, id, db), { status: 409, code: 'storage_recovery_busy' });
        assert.equal(await deleteSelectedRecording(db, recording, { channel: 'retention' }), 'busy');
        assert.equal(await deleteSelectedRecording(db, recording, { channel: 'browser', actorId: subject, actorEmail: user.email }), 'skipped');
        assert.equal(intent(2), undefined);
        assert.equal(remove.mock.callCount(), 0);
    };
    await withBillingLease(db, subject, blocked);
    user.storageRecovery.removingAt = now;
    await blocked();
    delete user.storageRecovery.removingAt;
    assert.deepEqual(await requestRecordingDeletion(actor, id, db), { id, state: 'pending' });
    assert.equal(await claim(), 0);
    assert.equal(user.billingLease, undefined);
});

test('durable recovery retries preserve one audit and one decrement without billing uncovered stock', async t => {
    const { memory, db, recordings, files, claim, subject } = fixture();
    const remove = t.mock.method(ingestionStorage, 'remove', async () => {});
    let interrupted = true;
    const find = recordings.find.bind(recordings);
    Object.assign(recordings, {
        find(filter: Record<string, unknown>) {
            const cursor = find(filter);
            return Object.assign(cursor, { project: () => cursor });
        },
        updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) => recordings.updateOne(filter, update),
        async findOneAndDelete(filter: Record<string, unknown>) {
            if (interrupted) throw new Error('Fixture interrupted after decrement');
            const row = await recordings.findOne(filter);
            if (row) recordings.values.splice(recordings.values.findIndex(value => (row._id as ObjectId).equals(value._id as ObjectId)), 1);
            return row;
        },
    });
    for (const collection of ['recording_passages', 'recording_shares']) {
        Object.assign(memory.collection(collection), { async deleteMany() { return { deletedCount: 0 }; } });
    }
    assert.equal(await claim(), 2);
    assert.equal((await processRecordingDeletions(db, 1, files[0]._id)).failed, 1);
    assert.equal(memory.user().storageUsed, 130);
    assert.equal(memory.user().billingAccount?.postpaidStorageOpening, undefined);
    interrupted = false;
    await recordings.updateOne({ _id: files[0]._id }, { $set: { 'apiDeletion.retryAt': new Date(0) } });
    assert.deepEqual(await processUploadMaintenance(5, db), { recovered: 0, cleaned: 0, failed: 0, more: false });
    const user = memory.user();
    assert.deepEqual([user.storageUsed, user.totalRecordings, user.totalDuration], [100, 1, 10]);
    assert.equal(user.billingAccount?.postpaidStorageOpening, undefined);
    assert.equal(user.billingAccount?.postpaidUsage?.outstandingMicros, 0);
    assert.deepEqual(recordings.values.map(row => row._id), [files[2]._id]);
    const logs = memory.collection(Collections.ADMIN_LOGS).values;
    assert.equal(logs.length, 2);
    for (const log of logs) {
        assert.equal(log.adminId, 'system');
        assert.deepEqual(log.details, { channel: 'storage-recovery', state: 'requested' });
    }
    assert.equal(remove.mock.callCount(), 3);
    const remaining = { authSubject: subject, _id: files[2]._id, r2Key: files[2]._id.toHexString() };
    assert.equal(await deleteSelectedRecording(db, remaining, { channel: 'browser', actorId: subject, actorEmail: user.email }), 'deleted');
    assert.equal(memory.user().billingAccount?.postpaidStorageOpening?.bytes, 100);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { ApiError } from './contracts';
import { processRecordingDeletions, requestRecordingDeletion } from './recording-deletions';
import { ingestionStorage } from './storage';
import type { ApiActor } from './tokens';

test('recording deletion resumes after a lost checkpoint without recounting or auditing twice', async t => {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb();
    const user = userFixture({ storageUsed: 60, totalRecordings: 2, totalDuration: 35 });
    const actor: ApiActor = { user, principal: { kind: 'api-key', owner: user.authSubject, connectionId: 'fixture-client',
        credentialId: 'fixture-key', scopes: ['recordings:delete'], issuedAt: new Date(), expiresAt: null } };
    memory.collection(Collections.USERS).values.push({ ...user });
    const recordings = memory.collection(Collections.RECORDINGS);
    const _id = new ObjectId();
    const id = _id.toHexString();
    recordings.values.push({ _id, authSubject: user.authSubject, r2Key: 'fixture-audio', fileSize: 45, duration: 30 });
    let failRemoval = true;
    Object.assign(recordings, {
        updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) => recordings.updateOne(filter, update),
        async findOneAndDelete(filter: Record<string, unknown>) {
            if (failRemoval) throw new Error('Fixture interruption after accounting');
            const row = await recordings.findOne(filter);
            if (row) recordings.values.length = 0;
            return row;
        },
    });
    for (const collection of ['recording_passages', 'recording_shares']) {
        Object.assign(memory.collection(collection), { async deleteMany() { return { deletedCount: 0 }; } });
    }
    const remove = t.mock.method(ingestionStorage, 'remove', async () => {});
    await assert.rejects(requestRecordingDeletion({ ...actor, principal: { ...actor.principal, scopes: [] } }, id, db), ApiError);
    assert.deepEqual(await requestRecordingDeletion({ ...actor, principal: { ...actor.principal, owner: 'different-owner' } }, id, db), { id, state: 'deleted' });
    assert.deepEqual(await requestRecordingDeletion(actor, id.toUpperCase(), db), { id, state: 'pending' });
    assert.deepEqual(await processRecordingDeletions(db), { deleted: 0, failed: 1, more: false });
    assert.equal(memory.user().storageUsed, 15);
    assert.equal(memory.user().totalRecordings, 1);
    assert.equal(memory.user().totalDuration, 5);
    assert.deepEqual(await requestRecordingDeletion(actor, id, db), { id, state: 'pending' });

    failRemoval = false;
    await recordings.updateOne({ _id }, { $set: { 'apiDeletion.retryAt': new Date(0) } });
    assert.deepEqual(await processRecordingDeletions(db), { deleted: 1, failed: 0, more: false });
    assert.deepEqual(await requestRecordingDeletion(actor, id, db), { id, state: 'deleted' });
    assert.equal(memory.user().storageUsed, 15);
    assert.equal(memory.user().totalRecordings, 1);
    assert.equal(memory.user().totalDuration, 5);
    assert.equal(memory.collection(Collections.ADMIN_LOGS).values.length, 1);
    assert.equal(remove.mock.callCount(), 2);
});

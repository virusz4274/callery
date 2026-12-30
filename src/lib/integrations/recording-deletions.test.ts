import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { ApiError } from './contracts';
import { deleteSelectedRecording, processRecordingDeletions, requestRecordingDeletion } from './recording-deletions';
import { ingestionStorage } from './storage';
import type { ApiActor } from './tokens';

test('OAuth deletion requires explicit scope, checks ownership and records the stable connection', async () => {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb(), user = userFixture();
    const actor: ApiActor = { user, principal: { kind: 'oauth', owner: user.authSubject, connectionId: 'oauth:fixture',
        credentialId: 'temporary-id', scopes: ['recordings:edit'], issuedAt: new Date(), expiresAt: null } };
    memory.collection(Collections.USERS).values.push({ ...user });
    const recordings = memory.collection(Collections.RECORDINGS);
    const id = new ObjectId(), other = new ObjectId();
    recordings.values.push({ _id: id, authSubject: user.authSubject }, { _id: other, authSubject: 'other-owner' });
    await assert.rejects(requestRecordingDeletion(actor, id.toHexString(), db), { code: 'insufficient_scope' });
    actor.principal.scopes.push('recordings:delete');
    assert.equal((await requestRecordingDeletion(actor, other.toHexString(), db)).state, 'deleted');
    assert.equal(recordings.values[1].apiDeletion, undefined);
    assert.equal((await requestRecordingDeletion(actor, id.toHexString(), db)).state, 'pending');
    assert.equal((recordings.values[0].apiDeletion as { tokenId: string }).tokenId, actor.principal.connectionId);
});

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

test('browser and retention deletion respect pending ingestion and the latest retention decision', async t => {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb();
    const user = userFixture({ storageSettings: { deletionPolicy: 'never' } });
    const row = { _id: new ObjectId(), authSubject: user.authSubject, recordedAt: new Date(0),
        r2Key: 'fixture', ingestionId: 'upload' };
    memory.collection(Collections.USERS).values.push({ ...user });
    memory.collection(Collections.RECORDINGS).values.push(row);
    memory.collection('integration_uploads').values.push({ _id: 'upload', state: 'finalizing' });
    const remove = t.mock.method(ingestionStorage, 'remove', async () => { throw new Error('Storage unavailable'); });
    const browser = { channel: 'browser' as const, actorId: user._id.toString(), actorEmail: user.email };
    assert.equal(await deleteSelectedRecording(db, row, browser), 'busy');
    assert.equal(await deleteSelectedRecording(db, row, { channel: 'retention' }), 'busy');
    memory.collection('integration_uploads').values[0].state = 'completed';
    assert.equal(await deleteSelectedRecording(db, row, { channel: 'retention' }), 'skipped');
    assert.equal(remove.mock.callCount(), 0);
    assert.equal(await deleteSelectedRecording(db, row, browser), 'pending');
    assert.equal(remove.mock.callCount(), 1);
    assert.equal(await deleteSelectedRecording(db, row, browser), 'pending');
    assert.equal(remove.mock.callCount(), 1);
    assert.equal(memory.collection(Collections.ADMIN_LOGS).values.length, 1);
});

test('changing retention to Never stops the next removal while keeping interrupted work recoverable', async t => {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb();
    const user = userFixture({ storageSettings: { deletionPolicy: '3m' }, totalRecordings: 2 });
    const users = memory.collection(Collections.USERS);
    users.values.push({ ...user });
    const recordings = memory.collection(Collections.RECORDINGS);
    const rows = ['first', 'second'].map(r2Key => ({
        _id: new ObjectId(), authSubject: user.authSubject, recordedAt: new Date(0), r2Key,
    }));
    recordings.values.push(...rows);
    const remove = t.mock.method(ingestionStorage, 'remove', async () => {
        users.values[0].storageSettings = { deletionPolicy: 'never' };
        throw new Error('Storage timed out');
    });
    assert.equal(await deleteSelectedRecording(db, rows[0], { channel: 'retention' }), 'pending');
    assert.equal(await deleteSelectedRecording(db, rows[1], { channel: 'retention' }), 'skipped');
    assert.equal(remove.mock.callCount(), 1);
    assert.ok(await recordings.findOne({ _id: rows[0]._id, 'apiDeletion.storageStartedAt': { $exists: true } }));
    assert.ok(await recordings.findOne({ _id: rows[1]._id, apiDeletion: { $exists: false } }));
    assert.equal(memory.user().totalRecordings, 2);
});

test('an audit outage before the first storage call leaves retention revocable', async t => {
    const memory = new MemoryBillingDatabase();
    const db = memory.asDb();
    const user = userFixture({ storageSettings: { deletionPolicy: '3m' }, totalRecordings: 1, storageUsed: 40 });
    memory.collection(Collections.USERS).values.push({ ...user });
    const row = { _id: new ObjectId(), authSubject: user.authSubject, recordedAt: new Date(0), r2Key: 'fixture' };
    const recordings = memory.collection(Collections.RECORDINGS);
    recordings.values.push(row);
    const remove = t.mock.method(ingestionStorage, 'remove', async () => {});
    const audit = t.mock.method(memory.collection(Collections.ADMIN_LOGS), 'updateOne', async () => { throw new Error('Offline'); });
    assert.equal(await deleteSelectedRecording(db, row, { channel: 'retention' }), 'pending');
    audit.mock.restore();
    assert.ok(await recordings.findOne({ _id: row._id, 'apiDeletion.storageStartedAt': { $exists: false } }));
    memory.collection(Collections.USERS).values[0].storageSettings = { deletionPolicy: 'never' };
    await recordings.updateOne({ _id: row._id }, { $set: { 'apiDeletion.retryAt': new Date(0) } });
    assert.deepEqual(await processRecordingDeletions(db), { deleted: 0, failed: 0, more: false });
    assert.equal(remove.mock.callCount(), 0);
    assert.ok(await recordings.findOne({ _id: row._id, apiDeletion: { $exists: false } }));
    assert.equal(memory.user().storageUsed, 40);
    assert.equal(memory.user().totalRecordings, 1);
});

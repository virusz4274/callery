import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import type { Recording, User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { userFixture } from '@/test/billing-fixtures';
import { deleteRecoveryArchive } from './archive-recovery';

test('archive purge admits one worker and a stale attempt cannot erase restored service', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async () => {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!);
    const db = client.db(`vt_recovery_${randomUUID().replaceAll('-', '')}`);
    const users = db.collection<User>(Collections.USERS);
    const audio = db.collection<Pick<Recording, '_id' | 'authSubject' | 'r2Key'>>(Collections.RECORDINGS);
    const user = userFixture({ storageUsed: 120, totalRecordings: 1, billingRecovery: {
        startedAt: new Date('2025-01-01'), purgeAt: new Date('2025-01-31'), purgingAt: new Date('2025-01-31'), warnings: [],
    } });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let running: ReturnType<typeof deleteRecoveryArchive> | undefined;
    try {
        await users.insertOne(user);
        await audio.insertOne({ _id: new ObjectId(), authSubject: user.authSubject, r2Key: 'fixture/old.mp3' });
        for (const name of ['recording_passages', 'recording_shares']) {
            await db.collection(name).insertMany([{ owner: user.authSubject }, { owner: 'other' }]);
        }
        running = deleteRecoveryArchive(db, user, async key => {
            assert.equal(key, 'fixture/old.mp3');
            entered.resolve();
            await release.promise;
        });
        await Promise.race([entered.promise, running.then(() => assert.fail('Purge failed to reach storage'))]);
        assert.equal(await deleteRecoveryArchive(db, user, async () => assert.fail('Another worker owns this purge')), 'deferred');
        release.resolve();
        assert.equal(await running, 'purged');
        assert.equal(await audio.countDocuments({ authSubject: user.authSubject }), 0);

        for (const name of ['recording_passages', 'recording_shares']) {
            assert.equal(await db.collection(name).countDocuments({ owner: user.authSubject }), 0);
            assert.equal(await db.collection(name).countDocuments({ owner: 'other' }), 1);
        }
        const fresh = new ObjectId();
        await audio.insertOne({ _id: fresh, authSubject: user.authSubject, r2Key: 'fixture/new.mp3' });
        await users.updateOne({ _id: user._id }, { $set: { storageUsed: 300, totalRecordings: 1 }, $unset: { billingRecovery: '' } });
        assert.equal(await deleteRecoveryArchive(db, user, async () => assert.fail('Old purge cannot see new storage')), 'deferred');
        assert.ok(await audio.findOne({ _id: fresh, authSubject: user.authSubject }));
        assert.equal((await users.findOne({ _id: user._id }))?.storageUsed, 300);
    } finally {
        release.resolve();
        await running?.catch(() => undefined);
        await db.dropDatabase();
        await client.close();
    }
});

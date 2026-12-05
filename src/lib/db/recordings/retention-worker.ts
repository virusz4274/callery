import { type ObjectId } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { deleteFromR2 } from '@/lib/r2';
import { decrementStorageUsed } from '@/lib/db/users';
import { purgeExpiredSoftDeletedUsers } from '@/lib/db/users/soft-delete';
import { deleteRecordings } from './write';
import { recordingRetentionCutoff, retentionCandidates } from './retention';
import type { Recording } from '../types';

export async function processRecordingRetention(now = new Date()) {
    const db = await getMongoDb();
    const progress = db.collection<{ _id: string; after?: ObjectId }>('worker_task_runs');
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const key = { _id: 'retention-cursor' };
    const saved = await progress.findOne(key);
    let after = saved?.after;
    const users = await retentionCandidates(db, after, 21);
    const result = { scanned: 0, deleted: 0, storageErrors: 0, more: false, purged: 0 };
    const deadline = Date.now() + 45_000;
    for (const user of users.slice(0, 20)) {
        if (Date.now() >= deadline || result.scanned >= 24) break;
        const cutoff = await recordingRetentionCutoff(db, user.authSubject, now);
        if (!cutoff) { after = user._id; continue; }
        const candidates = await recordings.find({ authSubject: user.authSubject, recordedAt: { $lt: cutoff }, apiDeletion: { $exists: false } })
            .sort({ recordedAt: 1, _id: 1 }).limit(Math.min(4, 24 - result.scanned))
            .project<Pick<Recording, '_id' | 'r2Key'>>({ _id: 1, r2Key: 1 }).toArray();
        for (const candidate of candidates) {
            if (Date.now() >= deadline) break;
            result.scanned++;
            const filter = { _id: candidate._id, authSubject: user.authSubject, r2Key: candidate.r2Key, recordedAt: { $lt: cutoff }, apiDeletion: { $exists: false } };
            if (!await recordings.findOne(filter, { projection: { _id: 1 } })) continue;
            try { await deleteFromR2(candidate.r2Key); }
            catch { result.storageErrors++; continue; }
            const removed = await deleteRecordings([candidate._id.toString()], user.authSubject);
            if (removed[0]) await decrementStorageUsed(user.authSubject, removed[0].fileSize);
            result.deleted += removed.length;
        }
        after = user._id;
    }
    const last = users.at(-1)?._id;
    result.more = last !== undefined && !last.equals(after);
    await progress.updateOne(key, result.more && after ? { $set: { after } } : { $unset: { after: '' } }, { upsert: true });
    if (!result.more && Date.now() < deadline) result.purged = (await purgeExpiredSoftDeletedUsers(2)).purged;
    return result;
}

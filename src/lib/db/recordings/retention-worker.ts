import { type ObjectId } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { deleteSelectedRecording } from '@/lib/integrations/recording-deletions';
import { purgeExpiredSoftDeletedUsers } from '@/lib/db/users/soft-delete';
import { recordingRetentionCutoff, retentionCandidates } from './retention';
import type { Recording } from '../types';

export async function processRecordingRetention(now = new Date()) {
    const db = await getMongoDb();
    const progress = db.collection<{ _id: string; after?: ObjectId; backlog?: boolean }>('worker_task_runs');
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const key = { _id: 'retention-cursor' };
    const saved = await progress.findOne(key);
    let after = saved?.after;
    let backlog = !!saved?.backlog;
    const users = await retentionCandidates(db, after, 21);
    const result = { scanned: 0, deleted: 0, failed: 0, deferred: 0, more: false, purged: 0, purgeFailed: 0, purgeDeferred: 0 };
    const deadline = Date.now() + 45_000;
    for (const user of users.slice(0, 20)) {
        if (Date.now() >= deadline || result.scanned >= 24) break;
        const cutoff = await recordingRetentionCutoff(db, user.authSubject, now);
        if (!cutoff) { after = user._id; continue; }
        const limit = Math.min(4, 24 - result.scanned);
        const candidates = await recordings.find({ authSubject: user.authSubject, recordedAt: { $lt: cutoff }, apiDeletion: { $exists: false },
            $or: [{ retentionRetryAt: { $exists: false } }, { retentionRetryAt: { $lte: now } }] })
            .sort({ recordedAt: 1, _id: 1 }).limit(limit + 1)
            .project<Pick<Recording, '_id' | 'r2Key' | 'authSubject'>>({ _id: 1, r2Key: 1, authSubject: 1 }).toArray();
        if (candidates.length > limit) backlog = true;
        for (const candidate of candidates.slice(0, limit)) {
            if (Date.now() >= deadline) { backlog = true; break; }
            result.scanned++;
            const state = await deleteSelectedRecording(db, candidate, { channel: 'retention' });
            if (state === 'deleted') result.deleted++;
            if (state === 'pending') result.failed++;
            if (state === 'busy') result.deferred++;
        }
        after = user._id;
    }
    // Finish this owner rotation before revisiting backlogs. Failed deletes have
    // their own durable retry schedule and never occupy the first page again.
    const last = users.at(-1)?._id;
    const continuing = last !== undefined && !last.equals(after);
    result.more = continuing || backlog;
    await progress.updateOne(key, continuing && after ? { $set: { after, backlog } } : { $unset: { after: '', backlog: '' } }, { upsert: true });
    if (!continuing && Date.now() < deadline) {
        const purge = await purgeExpiredSoftDeletedUsers(2);
        result.purged = purge.purged;
        result.purgeFailed = purge.failed;
        result.purgeDeferred = purge.deferred;
    }
    return result;
}

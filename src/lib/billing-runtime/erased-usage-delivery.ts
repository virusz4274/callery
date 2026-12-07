import 'server-only';
import type { Db, Filter, ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { erasedUsageDeliveries, retainErasedUsageDelivery, settleCanonicalTranscription } from './transcription-receipt';

/** A callback and erasure can race. Save proof for the exact receipt being
 * removed, then retry from the newer receipt if the comparison loses. */
async function removeRecordingWithProof<T>(db: Db, subject: string, id: ObjectId, remove: (filter: Filter<Recording>) => Promise<T | null>, extraFilter: Filter<Recording> = {}) {
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const owned = { _id: id, authSubject: subject, ...extraFilter };
    for (let attempt = 0; attempt < 10; attempt++) {
        const current = await recordings.findOne(owned, { projection: { transcriptionReceipt: 1 } });
        if (!current) return null;
        const receipt = current.transcriptionReceipt;
        if (receipt?.readyAt && !receipt.queuedAt) {
            await retainErasedUsageDelivery(db, subject, { ...receipt, readyAt: receipt.readyAt });
        }
        const removed = await remove({ ...owned,
            transcriptionReceipt: current.transcriptionReceipt === undefined ? { $exists: false } : current.transcriptionReceipt });
        if (removed !== null) return removed;
    }
    return undefined;
}

/** Return the deleted pre-image for media and statistics cleanup, null when
 * already absent, or undefined if concurrent settlement requires a retry. */
export async function deleteRecordingWithBillingProof(db: Db, subject: string, id: ObjectId, apiDeletionLease?: Date) {
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    return removeRecordingWithProof(db, subject, id, filter => recordings.findOneAndDelete(filter),
        apiDeletionLease ? { 'apiDeletion.retryAt': apiDeletionLease } : { apiDeletion: { $exists: false } });
}

export async function eraseRecordingsWithBillingProof(db: Db, subject: string, ids?: ObjectId[]) {
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const owned = { authSubject: subject, ...(ids ? { _id: { $in: ids } } : {}) };
    let deletedCount = 0;
    for await (const { _id } of recordings.find(owned, { projection: { _id: 1 } })) {
        const removed = await removeRecordingWithProof(db, subject, _id,
            async filter => (await recordings.deleteOne(filter)).deletedCount || null);
        if (removed === undefined) return { complete: false, deletedCount };
        if (removed) deletedCount += removed;
    }
    return { complete: !await recordings.findOne(owned, { projection: { _id: 1 } }), deletedCount };
}

/** The account receipt is the idempotency fence even if the process stops after settlement. */
export async function repairErasedUsageDelivery(db: Db, now = new Date(), limit = 12) {
    const rows = erasedUsageDeliveries(db);
    const result = { settled: 0, failed: 0 };
    const due = await rows.find({ settledAt: { $exists: false }, nextCheckAt: { $lte: now } }).sort({ nextCheckAt: 1, _id: 1 }).limit(limit).toArray();
    for (const row of due) {
        const fence = { _id: row._id, settledAt: { $exists: false } };
        const claimed = await rows.updateOne({ ...fence, nextCheckAt: row.nextCheckAt }, { $set: { nextCheckAt: new Date(+now + 5 * 60_000) } });
        if (!claimed.matchedCount) continue;
        try {
            await settleCanonicalTranscription(row.subject, row, db);
            if ((await rows.updateOne(fence, { $set: { settledAt: now } })).matchedCount) result.settled++;
        } catch { result.failed++; }
    }
    return result;
}

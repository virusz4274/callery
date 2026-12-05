import 'server-only';
import type { Db, Filter, ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { ledgerKey } from './account-ledger';
import { settleCanonicalTranscription, type TranscriptionUsageDelivery } from './transcription-receipt';

interface ErasedUsageDelivery extends TranscriptionUsageDelivery {
    _id: string;
    subject: string;
    nextCheckAt: Date;
    settledAt?: Date;
}

const deliveries = (db: Db) => db.collection<ErasedUsageDelivery>('billing_local_erased_audio');

/** Preserve the existing billing outbox before deleting the recording that proves delivery. */
async function retainErasedUsageDelivery(db: Db, subject: string, receipt: Recording['transcriptionReceipt']) {
    if (!receipt?.readyAt || receipt.queuedAt) return;
    if (receipt.authSubject !== subject || receipt.reservationId !== receipt.id) throw new Error('Transcription billing owner mismatch.');
    const { authSubject, id, reservationId, localUsage, consumedSeconds, includedSeconds, acceptedAt, readyAt } = receipt;
    const _id = ledgerKey(id), rows = deliveries(db);
    const proof = { subject, authSubject, id, reservationId, consumedSeconds, includedSeconds, acceptedAt };
    await rows.updateOne({ _id }, { $setOnInsert: { ...proof, readyAt, ...(localUsage ? { localUsage } : {}), nextCheckAt: new Date() } }, { upsert: true });
    if (!await rows.findOne({ _id, ...proof, localUsage: localUsage ?? { $exists: false } }, { projection: { _id: 1 } })) {
        throw new Error('The saved transcription delivery does not match this receipt.');
    }
}

/** A callback and erasure can race. Save proof for the exact receipt being
 * removed, then retry from the newer receipt if the comparison loses. */
async function removeRecordingWithProof<T>(db: Db, subject: string, id: ObjectId, remove: (filter: Filter<Recording>) => Promise<T | null>, extraFilter: Filter<Recording> = {}) {
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const owned = { _id: id, authSubject: subject, ...extraFilter };
    for (let attempt = 0; attempt < 10; attempt++) {
        const current = await recordings.findOne(owned, { projection: { transcriptionReceipt: 1 } });
        if (!current) return null;
        await retainErasedUsageDelivery(db, subject, current.transcriptionReceipt);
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
    const rows = deliveries(db);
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

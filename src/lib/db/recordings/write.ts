import { ObjectId } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { incrementContactRecordings } from '../contacts';
import { normalizeContactPhoneNumber } from '../contacts/normalize';
import type { CreateRecordingInput, Recording, UpdateRecordingInput } from '../types';
import { updateUserRecordingStats } from '../users';
import { removeRecordingDerivedData } from '../recording-derived-data';
import { flushSearchMetadata } from '@/lib/search/passages';

export function buildRecordingWriteData(data: CreateRecordingInput, timestamp: Date): Omit<Recording, '_id'> {
    return {
        ...data,
        normalizedPhoneNumber: normalizeContactPhoneNumber(data.phoneNumber),
        createdAt: timestamp,
        updatedAt: timestamp,
    };
}

/**
 * Update an existing recording.
 */
export async function updateRecording(
    recordingId: string,
    authSubject: string,
    data: UpdateRecordingInput,
    expectedTags?: string[],
): Promise<Recording | null> {
    const db = await getMongoDb();
    const updateData: Record<string, unknown> = {
        ...data,
        updatedAt: new Date(),
    };

    if (typeof data.phoneNumber === 'string') {
        updateData.normalizedPhoneNumber = normalizeContactPhoneNumber(data.phoneNumber);
    }

    const affectsSearch = ['contactId', 'recordedAt', 'isArchived', 'isStarred', 'tags'].some(key => Object.hasOwn(data, key));
    if (affectsSearch) updateData.searchMetadataPending = new ObjectId();
    const updated = await db.collection<Recording>(Collections.RECORDINGS).findOneAndUpdate(
        { _id: new ObjectId(recordingId), authSubject, ...(expectedTags && { tags: expectedTags }) },
        {
            $set: updateData,
        },
        { returnDocument: 'after' }
    );
    if (updated && affectsSearch) {
        try {
            await flushSearchMetadata(updated, db);
            delete updated.searchMetadataPending;
        } catch { /* The write succeeded. Maintenance retries the saved marker. */ }
    }
    return updated;
}

/**
 * Mark transcription usage as reported for a specific processing run.
 * Returns true only on the first successful mark for a given report ID.
 */
export async function markTranscriptionUsageReported(
    recordingId: string,
    authSubject: string,
    attemptId: string,
    reportId: string,
    receiptId?: string,
): Promise<boolean> {
    const db = await getMongoDb();

    const result = await db.collection<Recording>(Collections.RECORDINGS).updateOne(
        {
            _id: new ObjectId(recordingId),
            authSubject,
            transcriptionResultAttemptId: attemptId,
            ...(receiptId ? { 'transcriptionReceipt.id': receiptId, 'transcriptionReceipt.queuedAt': { $exists: false } } : { transcriptionUsageReportId: { $ne: reportId } }),
        },
        {
            $set: {
                transcriptionUsageReportId: reportId,
                ...(receiptId ? { 'transcriptionReceipt.queuedAt': new Date() } : {}),
                updatedAt: new Date(),
            },
        }
    );

    return result.modifiedCount > 0;
}

/**
 * Delete a recording by ID.
 * Note: This only deletes from MongoDB. R2 deletion should be handled separately.
 */
export async function deleteRecording(recordingId: string, authSubject: string): Promise<Recording | null> {
    const db = await getMongoDb();
    await removeRecordingDerivedData([recordingId], authSubject, db);

    const { deleteRecordingWithBillingProof } = await import('@/lib/billing-runtime/erased-usage-delivery');
    const result = await deleteRecordingWithBillingProof(db, authSubject, new ObjectId(recordingId));
    if (result === undefined) throw new Error('The recording changed during deletion. Try again.');

    if (result) {
        await updateUserRecordingStats(authSubject, {
            count: -1,
            duration: -result.duration,
        });

        if (result.contactId) {
            await incrementContactRecordings(result.contactId.toString(), authSubject, new Date(), -1);
        }
    }

    return result;
}

/**
 * Delete multiple recordings by IDs.
 * Returns the deleted recordings for R2 cleanup.
 */
export async function deleteRecordings(recordingIds: string[], authSubject: string): Promise<Recording[]> {
    const db = await getMongoDb();
    const objectIds = recordingIds.map((id) => new ObjectId(id));

    const candidates = await db
        .collection<Recording>(Collections.RECORDINGS)
        .find({
            _id: { $in: objectIds },
            authSubject,
            apiDeletion: { $exists: false },
        }, { projection: { _id: 1 } })
        .toArray();

    await removeRecordingDerivedData(candidates.map(recording => recording._id.toString()), authSubject, db);
    const { deleteRecordingWithBillingProof } = await import('@/lib/billing-runtime/erased-usage-delivery');
    const { enqueueRecordingDeletionWebhook } = await import('@/lib/integrations/recording-webhooks');
    const recordings: Recording[] = [];
    for (const { _id } of candidates) {
        // Callers retire storage first. Delivery is gated on removal of the
        // recording row, so a scheduler restart cannot announce erasure early.
        await enqueueRecordingDeletionWebhook(db, { owner: authSubject, recordingId: _id.toHexString(), occurredAt: new Date() });
        const removed = await deleteRecordingWithBillingProof(db, authSubject, _id);
        if (removed) recordings.push(removed);
    }

    if (recordings.length > 0) {
        const totalDuration = recordings.reduce((sum, recording) => sum + recording.duration, 0);
        await updateUserRecordingStats(authSubject, {
            count: -recordings.length,
            duration: -totalDuration,
        });

        for (const recording of recordings) {
            if (recording.contactId) {
                await incrementContactRecordings(recording.contactId.toString(), authSubject, new Date(), -1);
            }
        }
    }

    return recordings;
}

export async function claimRecordingForTranscription(id: string, subject: string, metadata: UpdateRecordingInput,
    execution?: { jobId: string; attemptId: string }): Promise<boolean> {
    const db = await getMongoDb();
    const result = await db.collection<Recording>(Collections.RECORDINGS).updateOne(
        { _id: new ObjectId(id), authSubject: subject, transcriptionStatus: { $ne: 'processing' },
            ...(execution ? { 'processingLease.kind': 'processing', 'processingLease.jobId': execution.jobId,
                'processingLease.attemptId': execution.attemptId, 'processingLease.until': { $gt: new Date() } } : {}) },
        { $set: { ...metadata, transcriptionStatus: 'processing', updatedAt: new Date() } },
    );
    return result.modifiedCount > 0;
}

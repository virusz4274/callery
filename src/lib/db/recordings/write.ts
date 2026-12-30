import { ObjectId } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { normalizeContactPhoneNumber } from '../contacts/normalize';
import type { CreateRecordingInput, Recording, UpdateRecordingInput } from '../types';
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
        { _id: new ObjectId(recordingId), authSubject, apiDeletion: { $exists: false }, ...(expectedTags && { tags: expectedTags }) },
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

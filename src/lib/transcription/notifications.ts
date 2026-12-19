import { getRecordingById } from '@/lib/db/recordings';
import { findUserByAuthSubject } from '@/lib/db/users';
import { createNotification } from '@/lib/notifications';
import { buildRecordingNotificationLink } from '@/lib/notification-links';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { ObjectId, type Db } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { logger } from '@/lib/logger';

/** Insert once per accepted result/outcome. Push is best effort after insertion. */
export async function notifyProcessingOutcome(owner: string, recordingId: string, outcome: 'completed' | 'partial' | 'failed', attemptId?: string): Promise<void> {
    let id: ObjectId | undefined;
    try {
        const recording = await getRecordingById(recordingId, owner);
        if (!recording) return;
        id = recording._id;
        if (attemptId && recording.transcriptionAttemptId && recording.transcriptionAttemptId !== attemptId) return;
        if (outcome === 'completed' && (recording.transcriptionStatus !== 'completed' || recording.transcriptionEnrichmentPending)) return;
        if (outcome === 'partial' && (!recording.fullTranscript || !recording.transcriptionEnrichmentPending)) return;
        if (outcome === 'failed' && (recording.transcriptionStatus !== 'failed' || recording.transcriptionEnrichmentPending)) return;
        const identity = outcome === 'failed' ? attemptId || recording.transcriptionAttemptId || recording.externalTranscriptionId
            : recording.transcriptionResultAttemptId || recording.transcriptionReceipt?.id || recording.externalTranscriptionId || attemptId;
        if (!identity) return;
        const user = await findUserByAuthSubject(owner);
        if (!user || user.softDelete?.isDeleted) return;
        const text = outcome === 'completed' ? { type: 'success' as const, title: 'Transcription Ready', message: `Your recording "${recording.standardizedDisplayName}" is ready.` }
            : outcome === 'partial' ? { type: 'warning' as const, title: 'Transcript Saved', message: `The transcript for "${recording.standardizedDisplayName}" is saved. AI enrichment needs attention.` }
                : { type: 'error' as const, title: 'Transcription Failed', message: `Processing failed for "${recording.standardizedDisplayName}".` };
        await createNotification(user._id, text.type, text.title, text.message, buildRecordingNotificationLink(recordingId),
            { eventKey: `processing:${recordingId}:${identity}:${outcome}` });
        if (recording.pendingProcessingNotice?.attemptId === attemptId && recording.pendingProcessingNotice?.outcome === outcome) {
            await (await getMongoDb()).collection<Recording>(Collections.RECORDINGS).updateOne({
                _id: id, authSubject: owner, 'pendingProcessingNotice.attemptId': attemptId, 'pendingProcessingNotice.outcome': outcome,
            }, { $unset: { pendingProcessingNotice: '' } });
        }
    } catch (error) {
        logger.error('Processing result saved; notification delivery failed:', error);
        if (!attemptId || !id && !ObjectId.isValid(recordingId)) return;
        try {
            await (await getMongoDb()).collection<Recording>(Collections.RECORDINGS).updateOne({
                _id: id ?? new ObjectId(recordingId), authSubject: owner, transcriptionAttemptId: attemptId,
            }, { $set: { pendingProcessingNotice: { outcome, attemptId, retryAt: new Date(Date.now() + 60_000) } } });
        } catch { logger.warn('The pending processing notice could not be saved.'); }
    }
}

/** Retry the in-app insertion only. The notification event key fences push delivery. */
export async function repairProcessingNotices(db: Db) {
    const rows = db.collection<Recording>(Collections.RECORDINGS);
    for await (const row of rows.find({ 'pendingProcessingNotice.retryAt': { $lte: new Date() } }, {
        projection: { authSubject: 1, pendingProcessingNotice: 1, transcriptionAttemptId: 1 },
    }).sort({ 'pendingProcessingNotice.retryAt': 1 }).limit(25)) {
        const notice = row.pendingProcessingNotice;
        if (!notice) continue;
        if (notice.attemptId !== row.transcriptionAttemptId) {
            await rows.updateOne({ _id: row._id, 'pendingProcessingNotice.attemptId': notice.attemptId }, { $unset: { pendingProcessingNotice: '' } });
            continue;
        }
        await notifyProcessingOutcome(row.authSubject, row._id.toHexString(), notice.outcome, notice.attemptId);
    }
}

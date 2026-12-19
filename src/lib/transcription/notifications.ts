import { getRecordingById } from '@/lib/db/recordings';
import { findUserByAuthSubject } from '@/lib/db/users';
import { createNotification } from '@/lib/notifications';
import { buildRecordingNotificationLink } from '@/lib/notification-links';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { ObjectId, type Db } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { logger } from '@/lib/logger';

/** Insert once per accepted result/outcome. Push is best effort after insertion. */
export async function notifyProcessingOutcome(owner: string, recordingId: string, outcome: 'completed' | 'partial' | 'failed', attemptId?: string): Promise<'sent' | 'skipped' | 'retry'> {
    let id: ObjectId | undefined;
    try {
        const recording = await getRecordingById(recordingId, owner);
        if (!recording) return 'skipped';
        id = recording._id;
        if (attemptId && recording.transcriptionAttemptId && recording.transcriptionAttemptId !== attemptId) return 'skipped';
        if (outcome === 'completed' && (recording.transcriptionStatus !== 'completed' || recording.transcriptionEnrichmentPending)) return 'skipped';
        if (outcome === 'partial' && (!recording.fullTranscript || !recording.transcriptionEnrichmentPending)) return 'skipped';
        if (outcome === 'failed' && (recording.transcriptionStatus !== 'failed' || recording.transcriptionEnrichmentPending)) return 'skipped';
        const identity = outcome === 'failed' ? attemptId || recording.transcriptionAttemptId || recording.externalTranscriptionId
            : recording.transcriptionResultAttemptId || recording.transcriptionReceipt?.id || recording.externalTranscriptionId || attemptId;
        if (!identity) return 'skipped';
        const user = await findUserByAuthSubject(owner);
        if (!user || user.softDelete?.isDeleted) return 'skipped';
        const text = outcome === 'completed' ? { type: 'success' as const, title: 'Transcription Ready', message: `Your recording "${recording.standardizedDisplayName}" is ready.` }
            : outcome === 'partial' ? { type: 'warning' as const, title: 'Transcript Saved', message: `The transcript for "${recording.standardizedDisplayName}" is saved. AI enrichment needs attention.` }
                : { type: 'error' as const, title: 'Transcription Failed', message: `Processing failed for "${recording.standardizedDisplayName}".` };
        await createNotification(user._id, text.type, text.title, text.message, buildRecordingNotificationLink(recordingId),
            { eventKey: `processing:${recordingId}:${identity}:${outcome}` });
        return 'sent';
    } catch (error) {
        logger.error('Processing result saved; notification delivery failed:', error);
        if (!attemptId || !id && !ObjectId.isValid(recordingId)) return 'retry';
        try {
            await (await getMongoDb()).collection<Recording>(Collections.RECORDINGS).updateOne({
                _id: id ?? new ObjectId(recordingId), authSubject: owner, transcriptionAttemptId: attemptId,
            }, { $set: { pendingProcessingNotice: { outcome, attemptId, retryAt: new Date(Date.now() + 60_000) } } });
        } catch { logger.warn('The pending processing notice could not be saved.'); }
        return 'retry';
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
        if (notice.attemptId === row.transcriptionAttemptId
            && await notifyProcessingOutcome(row.authSubject, row._id.toHexString(), notice.outcome, notice.attemptId) === 'retry') continue;
        // Successful insertions and obsolete notices are both terminal. Never
        // clear a newer retry that was scheduled while the notice was in flight.
        await rows.updateOne({ _id: row._id, authSubject: row.authSubject,
            'pendingProcessingNotice.attemptId': notice.attemptId, 'pendingProcessingNotice.outcome': notice.outcome,
            'pendingProcessingNotice.retryAt': notice.retryAt }, { $unset: { pendingProcessingNotice: '' } });
    }
}

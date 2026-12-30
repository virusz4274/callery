import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { Recording } from '@/lib/db/types';
import { TranscriptCorrectionSchema, prepareTranscriptCorrection } from '@/lib/transcript-corrections';
import { acquireRecordingMutationLease, releaseRecordingMutationLease } from '@/lib/processing-coordinator';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { flushSearchMetadata } from '@/lib/search/passages';
import { enqueueSearchIndex, enqueueTranscriptRefresh, resumeTranscriptRefresh } from '@/lib/integrations/jobs';
import { embeddingProfile } from '@/lib/search/profile';
import { assertSearchIndexingAccess } from '@/lib/search/reindex';
import { logger } from '@/lib/logger';

export function transcriptEditor(recording: Recording) {
    return {
        revision: recording.fullTranscript?.length ? transcriptRevision(recording.fullTranscript) : null,
        version: recording.transcriptEdit?.version ?? 0,
        originalTexts: Object.fromEntries((recording.fullTranscript ?? []).flatMap((segment, index) => segment.source ? [[String(index), segment.source.text]] : [])),
    };
}

/** Callers authenticate and authorize the recording first. Actor identity is never taken from an API payload. */
export async function saveTranscriptCorrections(recording: Recording, input: z.output<typeof TranscriptCorrectionSchema>) {
    const id = recording._id.toHexString();
    let lease: { owner: string; token: string } | undefined;
    try {
        const patch = prepareTranscriptCorrection(recording, input, input.expectedActor);
        if (!patch) return recording;
        lease = { owner: recording.authSubject, token: await acquireRecordingMutationLease(recording.authSubject, id, input.expectedRevision) };
        const db = await getMongoDb();
        // Capture both generations of an interrupted rebuild before discarding its work.
        const obsolete = patch.derivedContentStale
            ? [recording.searchIndex?.generation, recording.searchIndexWork?.previousGeneration]
                .filter((generation): generation is string => !!generation && !generation.startsWith('correction:'))
            : [];
        const updated = await db.collection<Recording>(Collections.RECORDINGS).findOneAndUpdate({
            _id: new ObjectId(id), authSubject: recording.authSubject, apiDeletion: { $exists: false }, 'processingLease.token': lease.token,
            ...(patch.derivedContentStale && { 'searchIndex.generation': recording.searchIndex?.generation ?? { $exists: false } }),
            fullTranscript: recording.fullTranscript, transcriptEdit: recording.transcriptEdit ?? { $exists: false },
            transcriptionStatus: 'completed', transcriptionEnrichmentPending: { $ne: true }, transcriptionQueuedJobId: { $exists: false },
        }, {
            $set: { ...patch, updatedAt: new Date(), ...(obsolete.length && { searchMetadataPending: new ObjectId() }) },
            ...(obsolete.length && { $addToSet: { obsoletePassageGenerations: { $each: obsolete } } }),
            ...(patch.derivedContentStale && { $unset: { searchIndexWork: '' as const } }),
        }, { returnDocument: 'after' });
        if (!updated) throw new Error('This transcript changed. Keep your draft and reload before saving.');
        if (obsolete.length) {
            try { await flushSearchMetadata(updated, db); }
            catch { logger.warn('Old transcript passages await cleanup; live revision checks prevent publication.'); }
        }
        return updated;
    } finally { if (lease) { try { await releaseRecordingMutationLease(lease.owner, id, lease.token); } catch { logger.warn('Transcript edit lease release will be recovered after expiry.'); } } }
}

export const RefreshSchema = z.object({ expectedActor: z.string().min(1), expectedRevision: z.string().regex(/^[a-f\d]{64}$/),
    mode: z.enum(['search', 'all', 'resume']) }).strict();

export async function refreshCorrectedTranscript(recording: Recording, input: z.output<typeof RefreshSchema>) {
    const id = recording._id.toHexString();
    if (!recording.fullTranscript?.length || transcriptRevision(recording.fullTranscript) !== input.expectedRevision) throw new Error('The transcript changed. Reload before refreshing AI outputs.');
    if (input.mode !== 'resume' && (recording.transcriptionStatus !== 'completed' || recording.transcriptionEnrichmentPending)) throw new Error('Finish or review the current processing job first.');
    const db = await getMongoDb();
    await assertSearchIndexingAccess(recording.authSubject, db);
    if (input.mode === 'resume') {
        await resumeTranscriptRefresh(recording.authSubject, recording._id.toHexString(), input.expectedRevision, db);
    } else if (input.mode === 'search') {
        const result = await enqueueSearchIndex(recording.authSubject, id, embeddingProfile().id, db, false, input.expectedRevision);
        if (result.state === 'needs_review') return { success: false as const, error: 'Search indexing needs administrator review before retrying.' };
        if (result.state === 'completed') return { success: true as const, message: 'The search index is already current.' };
    } else {
        const stale = recording.derivedContentStale;
        const steps = { summary: !!stale?.summary, transliteration: !!stale?.transliteration, embedding: !!stale?.embedding };
        if (!Object.values(steps).some(Boolean)) return { success: true as const, message: 'All AI outputs are already current.' };
        await enqueueTranscriptRefresh(recording.authSubject, recording._id.toHexString(), input.expectedRevision, steps, `correction:${randomUUID()}`);
    }
    wakeRecordingJobs();
    return { success: true as const, message: 'AI refresh queued.' };
}

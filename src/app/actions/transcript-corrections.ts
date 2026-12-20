'use server';

import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { getRecordingForActor } from '@/lib/team-policy';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { Recording } from '@/lib/db/types';
import { toRecordingResponse } from '@/lib/db/converters';
import { TranscriptCorrectionSchema, prepareTranscriptCorrection, type TranscriptCorrectionInput } from '@/lib/transcript-corrections';
import { acquireRecordingMutationLease, releaseRecordingMutationLease } from '@/lib/processing-coordinator';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { flushSearchMetadata } from '@/lib/search/passages';
import { enqueueSearchIndex, enqueueTranscriptRefresh, resumeTranscriptRefresh } from '@/lib/integrations/jobs';
import { embeddingProfile } from '@/lib/search/profile';
import { assertSearchIndexingAccess } from '@/lib/search/reindex';
import { logger } from '@/lib/logger';

async function editableRecording(id: string, expectedActor: string) {
    if (!/^[a-f\d]{24}$/i.test(id)) throw new Error('Recording not found.');
    const actor = await getAuthSubjectFromSession();
    if (!actor || actor !== expectedActor) throw new Error('The signed-in account changed. Reload before editing.');
    const recording = await getRecordingForActor(id, actor);
    if (!recording) throw new Error('Recording not found or editing access was removed.');
    return { actor, recording };
}

export async function getTranscriptEditorAction(id: string, expectedActor: string) {
    try {
        const { recording } = await editableRecording(id, expectedActor);
        return { success: true as const, version: recording.transcriptEdit?.version ?? 0,
            originalTexts: Object.fromEntries((recording.fullTranscript ?? []).flatMap((segment, index) => segment.source ? [[String(index), segment.source.text]] : [])) };
    } catch (error) { return { success: false as const, error: error instanceof Error ? error.message : 'Transcript editing is unavailable.' }; }
}

export async function saveTranscriptCorrectionsAction(id: string, raw: TranscriptCorrectionInput) {
    let lease: { owner: string; token: string } | undefined;
    try {
        const input = TranscriptCorrectionSchema.parse(raw);
        const { actor, recording } = await editableRecording(id, input.expectedActor);
        const patch = prepareTranscriptCorrection(recording, input, actor);
        if (!patch) return { success: true as const, recording: toRecordingResponse(recording) };
        lease = { owner: recording.authSubject, token: await acquireRecordingMutationLease(recording.authSubject, id, input.expectedRevision) };
        const db = await getMongoDb();
        // Capture both generations of an interrupted rebuild before discarding its work.
        const obsolete = patch.derivedContentStale
            ? [recording.searchIndex?.generation, recording.searchIndexWork?.previousGeneration]
                .filter((generation): generation is string => !!generation && !generation.startsWith('correction:'))
            : [];
        const updated = await db.collection<Recording>(Collections.RECORDINGS).findOneAndUpdate({
            _id: new ObjectId(id), authSubject: recording.authSubject, 'processingLease.token': lease.token,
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
        revalidatePath('/recordings'); revalidatePath('/files');
        return { success: true as const, recording: toRecordingResponse(updated) };
    } catch (error) {
        return { success: false as const, error: error instanceof z.ZodError ? 'Check the corrected text and speaker names.' : error instanceof Error ? error.message : 'Corrections could not be saved.' };
    } finally { if (lease) { try { await releaseRecordingMutationLease(lease.owner, id, lease.token); } catch { logger.warn('Transcript edit lease release will be recovered after expiry.'); } } }
}

const RefreshSchema = z.object({ expectedActor: z.string().min(1), expectedRevision: z.string().regex(/^[a-f\d]{64}$/),
    mode: z.enum(['search', 'all', 'resume']) }).strict();

export async function refreshCorrectedTranscriptAction(id: string, raw: z.input<typeof RefreshSchema>) {
    try {
        const input = RefreshSchema.parse(raw);
        const { recording } = await editableRecording(id, input.expectedActor);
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
    } catch (error) { return { success: false as const, error: error instanceof z.ZodError ? 'Choose valid refresh options.' : error instanceof Error ? error.message : 'AI refresh could not be queued.' }; }
}

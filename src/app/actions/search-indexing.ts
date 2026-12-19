'use server';

import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { z } from 'zod';
import { ObjectId, type Db } from 'mongodb';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { integrationDb } from '@/lib/integrations/database';
import { enqueueSearchIndex, type IngestionJob } from '@/lib/integrations/jobs';
import type { Recording } from '@/lib/db/types';
import { assertSearchIndexingAccess } from '@/lib/search/reindex';
import { embeddingProfile } from '@/lib/search/profile';
import { inspectSearchReadiness } from '@/lib/search/readiness';
import { recordingSearchFilter } from '@/lib/search/retrieval';
import type { SearchIndexingScope, SearchIndexingStatus } from '@/lib/search/types';
import { OrganizationFilterSchema } from '@/lib/recording-metadata';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { logger } from '@/lib/logger';

const DateBoundary = z.union([z.iso.date(), z.iso.datetime()]);
const Scope = OrganizationFilterSchema.extend({ contactId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    startDate: DateBoundary.optional(), endDate: DateBoundary.optional() }).strict();
const BATCH_SIZE = 100;

function candidates(owner: string, scope: SearchIndexingScope, profileId: string) {
    return { ...recordingSearchFilter(owner, scope), 'fullTranscript.0': { $exists: true }, transcriptionStatus: 'completed' as const,
        transcriptionEnrichmentPending: { $ne: true }, transcriptionQueuedJobId: { $exists: false },
        $or: [{ 'searchIndex.profileId': { $ne: profileId } }, { 'searchIndex.state': { $ne: 'ready' } }] };
}

async function availableCandidates(owner: string, scope: SearchIndexingScope, profileId: string, db: Db) {
    // Already admitted and operator-review work must not occupy every slot in
    // the next bounded batch, starving later recordings in a large archive.
    const busy = await db.collection<IngestionJob>('integration_jobs').find({ owner, kind: 'search_index', searchProfileId: profileId,
        $or: [{ state: { $in: ['pending', 'running', 'submitted', 'needs_review'] } },
            { state: 'failed', 'processingStatus.retryAction': 'contact_admin' }] }).project<Pick<IngestionJob, 'recordingId' | 'searchTranscriptRevision' | 'state' | 'processingStatus'>>(
        { recordingId: 1, searchTranscriptRevision: 1, state: 1, processingStatus: 1 }).toArray();
    const knownFailures = busy.filter(job => job.state === 'failed' && job.searchTranscriptRevision
        && job.processingStatus?.providerOutcome !== 'unknown' && ObjectId.isValid(job.recordingId));
    const revisions = new Map<string, string>();
    if (knownFailures.length) {
        const rows = await db.collection<Recording>(Collections.RECORDINGS).find({
            authSubject: owner, _id: { $in: knownFailures.map(job => new ObjectId(job.recordingId)) },
        }).project<Pick<Recording, '_id' | 'searchIndex'>>({ 'searchIndex.transcriptRevision': 1 }).toArray();
        for (const row of rows) if (row.searchIndex?.transcriptRevision) revisions.set(row._id.toString(), row.searchIndex.transcriptRevision);
    }
    const checked = new Set(knownFailures);
    const relevant = busy.filter(job => !checked.has(job) || !revisions.has(job.recordingId)
        || revisions.get(job.recordingId) === job.searchTranscriptRevision);
    const ids = relevant.filter(job => ObjectId.isValid(job.recordingId)).map(job => new ObjectId(job.recordingId));
    return { filter: { ...candidates(owner, scope, profileId), ...(ids.length ? { _id: { $nin: ids } } : {}) },
        needsReview: relevant.filter(job => job.state === 'failed' || job.state === 'needs_review').length };
}

export async function getSearchIndexingStatusAction(scope: SearchIndexingScope = {}, expectedOwner?: string): Promise<{ success: true; status: SearchIndexingStatus } | { success: false; error: string }> {
    try {
        const owner = await getAuthSubjectFromSession();
        if (!owner) return { success: false, error: 'Sign in to manage search indexing.' };
        if (owner !== expectedOwner) return { success: false, error: 'The signed-in account changed. Refresh before managing indexing.' };
        const parsed = Scope.safeParse(scope);
        if (!parsed.success) return { success: false, error: 'Choose valid contact and date filters.' };
        const db = await getMongoDb(), profile = embeddingProfile();
        const jobs = db.collection<IngestionJob>('integration_jobs');
        const match = { owner, kind: 'search_index' as const, searchProfileId: profile.id };
        const { filter: availableFilter, needsReview } = await availableCandidates(owner, parsed.data, profile.id, db);
        const [eligible, available, queued, running, readiness] = await Promise.all([
            db.collection<Recording>(Collections.RECORDINGS).countDocuments(candidates(owner, parsed.data, profile.id)),
            db.collection<Recording>(Collections.RECORDINGS).countDocuments(availableFilter),
            jobs.countDocuments({ ...match, state: 'pending' }), jobs.countDocuments({ ...match, state: 'running' }),
            inspectSearchReadiness(db),
        ]);
        return { success: true, status: { eligible, available, queued, running, needsReview, ready: readiness.ready, message: readiness.message, batchSize: BATCH_SIZE } };
    } catch (error) {
        logger.error('Could not check saved-transcript indexing:', error);
        return { success: false, error: 'Search indexing status is unavailable. Check the embedding configuration or try again.' };
    }
}

/** Explicit approval of at most 100 saved transcripts; never submits audio or changes its usage receipt. */
export async function startSearchIndexingAction(scope: SearchIndexingScope = {}, expectedOwner?: string, approvedMaximum?: number): Promise<{
    success: true; queued: number; needsReview: number; alreadyReady: number;
} | { success: false; error: string }> {
    try {
        const owner = await getAuthSubjectFromSession();
        if (!owner) return { success: false, error: 'Sign in to index saved transcripts.' };
        if (owner !== expectedOwner) return { success: false, error: 'The signed-in account changed. Refresh before starting indexing.' };
        const parsed = Scope.safeParse(scope);
        if (!parsed.success) return { success: false, error: 'Choose valid contact and date filters.' };
        if (approvedMaximum === undefined || !Number.isSafeInteger(approvedMaximum) || approvedMaximum < 1 || approvedMaximum > BATCH_SIZE) {
            return { success: false, error: 'Confirm how many saved transcripts to index.' };
        }
        const db = await integrationDb(), profile = embeddingProfile();
        await assertSearchIndexingAccess(owner, db);
        const readiness = await inspectSearchReadiness(db);
        if (!readiness.ready) return { success: false, error: readiness.message };
        const recordings = await db.collection<Recording>(Collections.RECORDINGS)
            .find((await availableCandidates(owner, parsed.data, profile.id, db)).filter).sort({ recordedAt: -1, _id: -1 }).limit(approvedMaximum).toArray();
        let queued = 0, needsReview = 0, alreadyReady = 0;
        try {
            for (const recording of recordings) {
                const revision = transcriptRevision(recording.fullTranscript!);
                const result = await enqueueSearchIndex(owner, recording._id.toString(), profile.id, db, false, revision);
                if (result.state === 'needs_review') needsReview++;
                else if (result.state === 'completed') alreadyReady++;
                else queued++;
            }
        } catch (error) {
            logger.error('Indexing admission interrupted:', error);
            const remaining = recordings.length - queued - needsReview - alreadyReady;
            return { success: false, error: `${queued} queued, ${needsReview} need review, ${alreadyReady} already indexed. ${remaining} unconfirmed. Refresh the status before retrying.` };
        } finally {
            if (queued) wakeRecordingJobs();
        }
        return { success: true, queued, needsReview, alreadyReady };
    } catch (error) {
        logger.error('Could not queue saved-transcript indexing:', error);
        return { success: false, error: 'Indexing could not be started. Check processing access and provider configuration, then try again.' };
    }
}

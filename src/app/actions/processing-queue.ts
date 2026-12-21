'use server';

import { confirmUndeliveredProcessing } from '@/lib/transcription/review';
import { requiresTranscriptReview } from '@/lib/transcription/processing-errors';
import { requireCurrentAdmin } from '@/lib/admin-auth';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { Recording } from '@/lib/db/types';
import { mutateProcessingCoordinator, providerWaitUsesCapacity, readProcessingCoordinator, releaseRecordingProcessingLease,
    updateProcessingLimits, type ProcessingLimits } from '@/lib/processing-coordinator';
import { z } from 'zod';
import { logAdminAction } from './audit-log';
import { readProviderCooldowns } from '@/lib/transcription/provider-cooldowns';
import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';
import { readDeletionBacklog, readMaintenanceStatus, readProcessingBacklog } from '@/lib/maintenance-status';

const capacityChanges = z.object({ active: z.number().int(), asyncGlobal: z.number().int(), asyncPerProvider: z.number().int(),
    asyncPerOwner: z.number().int() }).partial().strict().refine(changes => Object.values(changes).some(value => value !== undefined));
const reviewFilter = { 'processingLease.reviewAt': { $type: 'date' as const } };
const reviewLimit = 50;

export async function getProcessingQueueStatus() {
    await requireCurrentAdmin();
    const db = await getMongoDb();
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const [current, cooldowns, parked, parkedCount, backlog, schedules, deletions] = await Promise.all([readProcessingCoordinator(db), readProviderCooldowns(db),
        recordings.find(reviewFilter, { projection: { authSubject: 1, 'processingLease.jobId': 1, 'processingLease.attemptId': 1,
            transcriptionJobId: 1, transcriptionAttemptId: 1, processingStatus: 1 } })
            .sort({ 'processingLease.reviewAt': 1, _id: 1 }).limit(reviewLimit).toArray(), recordings.countDocuments(reviewFilter),
        readProcessingBacklog(db).catch(() => null), readMaintenanceStatus(db).catch(() => null), readDeletionBacklog(db).catch(() => null)]);
    const waitingByProvider = new Map<string, number>();
    const now = new Date();
    for (const wait of current.waits) if (providerWaitUsesCapacity(wait, now)) {
        waitingByProvider.set(wait.provider, (waitingByProvider.get(wait.provider) ?? 0) + 1);
    }
    const providerCapacity = [...new Set([...waitingByProvider.keys(), ...cooldowns.keys()])].sort().map(provider => {
        const waiting = waitingByProvider.get(provider) ?? 0;
        return { provider, waiting, limit: current.limits.asyncPerProvider, atCapacity: waiting >= current.limits.asyncPerProvider,
            cooldownUntil: cooldowns.get(provider)?.toISOString() };
    });
    const reviews = new Map<string, { jobId: string; attemptId: string; recordingId: string; owner: string;
        transcriptIssue?: 'empty_transcript' | 'transcript_envelope_exceeded' }>();
    for (const row of parked) {
        const { jobId, attemptId } = row.processingLease ?? {};
        if (!jobId || !attemptId) continue;
        const code = row.transcriptionJobId === jobId && row.transcriptionAttemptId === attemptId && requiresTranscriptReview(row.processingStatus)
            ? row.processingStatus?.code : undefined;
        reviews.set(attemptId, { jobId, attemptId, recordingId: row._id.toHexString(), owner: row.authSubject,
            ...(code === 'empty_transcript' || code === 'transcript_envelope_exceeded' ? { transcriptIssue: code } : {}) });
    }
    let review = parkedCount;
    for (const item of [...current.slots.filter(slot => slot.state === 'quarantined'), ...current.waits.filter(wait => wait.state === 'unknown')]) {
        if (reviews.has(item.attemptId)) continue;
        review++;
        reviews.set(item.attemptId, { jobId: item.jobId, attemptId: item.attemptId, recordingId: item.recordingId, owner: item.owner });
    }
    return { limits: current.limits, configuredLimits: current.configuredLimits, ceilings: current.ceilings, providerCapacity, backlog, schedules, deletions,
        active: current.activeCount, waiting: current.providerWaitCount, review, reviews: [...reviews.values()].slice(0, reviewLimit) };
}

/** Explicit confirmation clears the recording guard and any remaining provider reservation. */
export async function reconcileProcessingQueueReview(raw: { jobId: string; attemptId: string; verifiedNoDelivery: true }) {
    const admin = await requireCurrentAdmin(), db = await getMongoDb();
    const input = z.object({ jobId: z.string().min(1).max(1000), attemptId: z.string().min(1).max(500), verifiedNoDelivery: z.literal(true) }).strict().parse(raw);
    await confirmUndeliveredProcessing(db, input);
    const reviewed = await mutateProcessingCoordinator(db, current => {
        const match = current.slots.find(item => item.jobId === input.jobId && item.attemptId === input.attemptId && item.state === 'quarantined')
            || current.waits.find(item => item.jobId === input.jobId && item.attemptId === input.attemptId && item.state === 'unknown');
        if (!match) return;
        return { next: { ...current, slots: current.slots.filter(item => item.jobId !== input.jobId || item.attemptId !== input.attemptId),
            waits: current.waits.filter(item => item.jobId !== input.jobId || item.attemptId !== input.attemptId) }, result: match };
    });
    if (reviewed) await releaseRecordingProcessingLease(db, reviewed.owner, reviewed.recordingId, input);
    else {
        const released = await db.collection<Recording>(Collections.RECORDINGS).updateOne({ ...reviewFilter, 'processingLease.kind': 'processing',
            'processingLease.jobId': input.jobId, 'processingLease.attemptId': input.attemptId }, { $unset: { processingLease: '' } });
        if (!released.matchedCount) throw new Error('This processing review changed. Refresh before continuing.');
    }
    await logAdminAction(admin._id.toString(), 'ASYNC_JOB_RETRY', { purpose: 'processing_capacity_reconciled', ...input }, input.jobId, 'SYSTEM');
    wakeRecordingJobs({ fillCapacity: true });
    return { success: true };
}

export async function saveProcessingQueueLimits(limits: Partial<ProcessingLimits>) {
    const admin = await requireCurrentAdmin(), db = await getMongoDb();
    const changes = capacityChanges.parse(limits);
    await updateProcessingLimits(changes, db);
    await logAdminAction(admin._id.toString(), 'SETTINGS_UPDATE', { processingLimits: changes }, 'system', 'SYSTEM');
    wakeRecordingJobs({ fillCapacity: true });
    return { success: true };
}

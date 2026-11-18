'use server';

import { requireCurrentAdmin } from '@/lib/admin-auth';
import { getMongoDb } from '@/lib/mongodb';
import { readProcessingCoordinator, updateProcessingLimits, type ProcessingLimits } from '@/lib/processing-coordinator';
import { mutateProcessingCoordinator, releaseRecordingProcessingLease } from '@/lib/processing-coordinator';
import { z } from 'zod';
import { logAdminAction } from './audit-log';

export async function getProcessingQueueStatus() {
    await requireCurrentAdmin();
    const current = await readProcessingCoordinator(await getMongoDb());
    return { limits: current.limits, active: current.slots.length, waiting: current.waits.length,
        review: current.slots.filter(slot => slot.state === 'quarantined').length + current.waits.filter(wait => wait.state === 'unknown').length,
        reviews: [...current.slots.filter(slot => slot.state === 'quarantined'), ...current.waits.filter(wait => wait.state === 'unknown')]
            .map(item => ({ jobId: item.jobId, attemptId: item.attemptId, recordingId: item.recordingId, owner: item.owner })) };
}

/** Explicit confirmation releases capacity only; it never acknowledges an expense or replays work. */
export async function reconcileProcessingQueueReview(raw: { jobId: string; attemptId: string; providerStopped: true }) {
    const admin = await requireCurrentAdmin(), db = await getMongoDb();
    const input = z.object({ jobId: z.string().min(1).max(1000), attemptId: z.string().min(1).max(500), providerStopped: z.literal(true) }).strict().parse(raw);
    const reviewed = await mutateProcessingCoordinator(db, current => {
        const match = current.slots.find(item => item.jobId === input.jobId && item.attemptId === input.attemptId && item.state === 'quarantined')
            || current.waits.find(item => item.jobId === input.jobId && item.attemptId === input.attemptId && item.state === 'unknown');
        if (!match) throw new Error('This processing review changed. Refresh before continuing.');
        return { next: { ...current, slots: current.slots.filter(item => item.jobId !== input.jobId || item.attemptId !== input.attemptId),
            waits: current.waits.filter(item => item.jobId !== input.jobId || item.attemptId !== input.attemptId) }, result: match };
    });
    if (reviewed) await releaseRecordingProcessingLease(db, reviewed.owner, reviewed.recordingId, input);
    await logAdminAction(admin._id.toString(), 'ASYNC_JOB_RETRY', { purpose: 'processing_capacity_reconciled', ...input }, input.jobId, 'SYSTEM');
    return { success: true };
}

export async function saveProcessingQueueLimits(limits: ProcessingLimits) {
    const admin = await requireCurrentAdmin(), db = await getMongoDb();
    await updateProcessingLimits(limits, db);
    await logAdminAction(admin._id.toString(), 'SETTINGS_UPDATE', { processingLimits: limits }, 'system', 'SYSTEM');
    return { success: true };
}

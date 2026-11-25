'use server';

import { requireCurrentAdmin } from '@/lib/admin-auth';
import { getMongoDb } from '@/lib/mongodb';
import { readProcessingCoordinator, updateProcessingLimits, type ProcessingLimits } from '@/lib/processing-coordinator';
import { mutateProcessingCoordinator, releaseRecordingProcessingLease } from '@/lib/processing-coordinator';
import { z } from 'zod';
import { logAdminAction } from './audit-log';
import { readProviderCooldowns } from '@/lib/transcription/provider-cooldowns';
import { wakeRecordingJobs } from '@/lib/integrations/dispatch-wake';

const capacityChanges = z.object({ active: z.number().int(), asyncGlobal: z.number().int(), asyncPerProvider: z.number().int(),
    asyncPerOwner: z.number().int() }).partial().strict().refine(changes => Object.values(changes).some(value => value !== undefined));

export async function getProcessingQueueStatus() {
    await requireCurrentAdmin();
    const db = await getMongoDb();
    const [current, cooldowns] = await Promise.all([readProcessingCoordinator(db), readProviderCooldowns(db)]);
    const waitingByProvider = new Map<string, number>();
    for (const wait of current.waits) waitingByProvider.set(wait.provider, (waitingByProvider.get(wait.provider) ?? 0) + 1);
    const providerCapacity = [...new Set([...waitingByProvider.keys(), ...cooldowns.keys()])].sort().map(provider => {
        const waiting = waitingByProvider.get(provider) ?? 0;
        return { provider, waiting, limit: current.limits.asyncPerProvider, atCapacity: waiting >= current.limits.asyncPerProvider,
            cooldownUntil: cooldowns.get(provider)?.toISOString() };
    });
    return { limits: current.limits, configuredLimits: current.configuredLimits, ceilings: current.ceilings, providerCapacity,
        active: current.slots.length, waiting: current.waits.length,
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

export async function saveProcessingQueueLimits(limits: Partial<ProcessingLimits>) {
    const admin = await requireCurrentAdmin(), db = await getMongoDb();
    const changes = capacityChanges.parse(limits);
    await updateProcessingLimits(changes, db);
    await logAdminAction(admin._id.toString(), 'SETTINGS_UPDATE', { processingLimits: changes }, 'system', 'SYSTEM');
    wakeRecordingJobs({ fillCapacity: true });
    return { success: true };
}

import { after } from 'next/server';
import type { Db } from 'mongodb';
import { logger } from '@/lib/logger';
import { getMongoDb } from '@/lib/mongodb';
import { readProcessingCoordinator } from '@/lib/processing-coordinator';
import { workerBindings, type MaintenanceTask, type WorkerJobMessage, type WorkerRecordingQueue } from '@/lib/worker-bindings';

/** Queue messages wake consumers. The MongoDB pool still grants each execution lease. */
export async function publishRecordingWork(queue: WorkerRecordingQueue, options: { db?: Db; recoverCallbacks?: boolean } = {}): Promise<void> {
    const coordinator = await readProcessingCoordinator(options.db ?? await getMongoDb());
    const available = coordinator.limits.active - coordinator.activeCount;
    const count = Math.max(options.recoverCallbacks ? 1 : 0, available);
    const message: WorkerJobMessage = { task: 'recordings' };
    if (count > 1 && queue.sendBatch) {
        await queue.sendBatch(Array.from({ length: count }, () => ({ body: message })));
    } else {
        for (let index = 0; index < count; index++) await queue.send(message);
    }
}

/** The database write comes first. A missed signal is recovered by the scheduler. */
export function wakeRecordingJobs(options?: { fillCapacity?: boolean }): void {
    const queue = workerBindings()?.RECORDING_QUEUE;
    after(async () => {
        try {
            if (queue) {
                await queue.send({ task: 'recordings', ...(options?.fillCapacity ? { fillCapacity: true } : {}) });
            }
            else {
                const { dispatchTranscriptionJobs } = await import('./jobs');
                await dispatchTranscriptionJobs();
            }
        } catch {
            logger.error('[recording-worker] Wake failed; saved work remains eligible.');
        }
    });
}

export function wakeMaintenance(task: MaintenanceTask, nodeFallback?: () => Promise<unknown>): void {
    const queue = workerBindings()?.MAINTENANCE_QUEUE;
    if (!queue && !nodeFallback) return;
    after(async () => {
        try {
            if (queue) await queue.send({ task });
            else await nodeFallback?.();
        } catch {
            logger.error(`[maintenance] ${task} wake failed; scheduled recovery remains available.`);
        }
    });
}

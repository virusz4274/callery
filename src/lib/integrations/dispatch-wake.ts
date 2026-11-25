import { after } from 'next/server';
import { logger } from '@/lib/logger';
import { workerBindings, type MaintenanceTask } from '@/lib/worker-bindings';

/** The database write comes first. A missed signal is recovered by the scheduler. */
export function wakeRecordingJobs(): void {
    const queue = workerBindings()?.RECORDING_QUEUE;
    after(async () => {
        try {
            if (queue) await queue.send({ task: 'recordings' });
            else {
                const { processTranscriptionJobs } = await import('./jobs');
                await processTranscriptionJobs();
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

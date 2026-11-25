import { randomUUID } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import { getMongoDb } from '@/lib/mongodb';
import { billingEnabled } from '@/lib/config';
import { logger } from '@/lib/logger';
import type { CalleryWorkerBindings, MaintenanceTask, WorkerJobMessage } from '@/lib/worker-bindings';

interface QueueDelivery {
    body: unknown;
    ack(): void;
    retry(): void;
}

const maintenanceTasks: readonly MaintenanceTask[] = ['ingestion', 'payment-events', 'billing', 'support', 'exports', 'retention', 'digest'];

function backgroundTask(body: unknown): WorkerJobMessage['task'] | undefined {
    if (!body || typeof body !== 'object' || !('task' in body)) return;
    const task = body.task;
    if (task === 'recordings') return task;
    return maintenanceTasks.find(value => value === task);
}

export function scheduledTasks(now: Date): MaintenanceTask[] {
    const minute = now.getUTCMinutes();
    const hour = now.getUTCHours();
    const tasks: MaintenanceTask[] = [];
    if (minute % 5 === 0) tasks.push('ingestion');
    if (minute % 5 === 1) tasks.push('payment-events');
    if (minute % 5 === 2) tasks.push('billing');
    if (minute % 5 === 3) tasks.push('support');
    if (minute % 5 === 4) tasks.push('exports');
    if (hour === 3 && minute % 15 === 7) tasks.push('retention');
    if (hour >= 8 && minute === 8 && (now.getUTCDay() === 1 || now.getUTCDate() === 1)) tasks.push('digest');
    return tasks;
}

export async function publishScheduledTasks(bindings: CalleryWorkerBindings, scheduledTime: number) {
    const queue = bindings.MAINTENANCE_QUEUE;
    if (!queue) return;
    await Promise.all(scheduledTasks(new Date(scheduledTime)).map(task => queue.send({ task })));
}

export async function consumeWorkerJobs(messages: readonly QueueDelivery[], bindings: CalleryWorkerBindings,
    run: (task: WorkerJobMessage['task']) => Promise<boolean> = runWorkerJob) {
    for (const message of messages) {
        const task = backgroundTask(message.body);
        if (!task) { message.ack(); continue; }
        try {
            const more = await run(task);
            if (more) {
                const queue = task === 'recordings' ? bindings.RECORDING_QUEUE : bindings.MAINTENANCE_QUEUE;
                await queue?.send({ task });
            }
            message.ack();
        } catch {
            logger.error(`[worker] ${task} invocation failed.`);
            message.retry();
        }
    }
}

async function runWorkerJob(task: WorkerJobMessage['task']): Promise<boolean> {
    if (task === 'recordings') {
        const { dispatchTranscriptionJobs } = await import('@/lib/integrations/jobs');
        return (await dispatchTranscriptionJobs(1)) > 0;
    }

    const db = await getMongoDb();
    const runs = db.collection<{ _id: string }>('worker_task_runs');
    const now = new Date();
    const lease = { token: randomUUID(), until: new Date(now.valueOf() + 15 * 60_000) };
    const claim = await runs.findOneAndUpdate({ _id: task, $or: [{ 'lease.until': { $exists: false } }, { 'lease.until': { $lte: now } }] },
        { $set: { lease, lastStartedAt: now } }, { upsert: true, returnDocument: 'after' }).catch((error: unknown) => {
        if (error instanceof MongoServerError && error.code === 11000) return null;
        throw error;
    });
    if (!claim) return false;

    const fence = { _id: task, 'lease.token': lease.token };
    try {
        const more = await runMaintenanceTask(task);
        await runs.updateOne(fence, { $set: { lastSucceededAt: new Date() }, $unset: { lease: '' } });
        return more;
    } catch (error) {
        await runs.updateOne(fence, { $set: { lastFailedAt: new Date() }, $unset: { lease: '' } });
        throw error;
    }
}

async function runMaintenanceTask(task: MaintenanceTask): Promise<boolean> {
    switch (task) {
        case 'ingestion': {
            const [{ processUploadMaintenance }, { repairTranscriptionQueue }, { workerBindings }, { readProcessingCoordinator }] = await Promise.all([
                import('@/lib/integrations/worker'), import('@/lib/integrations/jobs'), import('@/lib/worker-bindings'), import('@/lib/processing-coordinator'),
            ]);
            const db = await getMongoDb();
            await repairTranscriptionQueue(db);
            const queue = workerBindings()?.RECORDING_QUEUE;
            if (queue) await queue.send({ task: 'recordings' });
            const uploads = await processUploadMaintenance(5, db);
            const oldest = await db.collection<{ createdAt: Date }>('integration_jobs').findOne({ state: 'pending' },
                { sort: { createdAt: 1 }, projection: { _id: 0, createdAt: 1 } });
            const coordinator = await readProcessingCoordinator(db);
            logger.info('[worker] Recording queue snapshot', { pendingAgeMs: oldest ? Date.now() - oldest.createdAt.valueOf() : 0,
                active: coordinator.slots.length, providerWaits: coordinator.waits.length, uploads });
            return false;
        }
        case 'payment-events': {
            if (!billingEnabled()) return false;
            const [{ processPaymentInbox }, { dodoPaymentProvider }] = await Promise.all([
                import('@/lib/billing-runtime/reconciliation'), import('@/lib/billing-runtime/dodo-payment-provider'),
            ]);
            const db = await getMongoDb();
            const connection = await dodoPaymentProvider.loadWorker(db);
            if (!connection) return false;
            const result = await processPaymentInbox(db, connection.adapter);
            const oldest = await db.collection<{ receivedAt: Date }>('billing_provider_event_inbox').findOne({ status: 'pending',
                nextAttemptAt: { $lte: new Date() }, discoveryPartition: { $exists: false },
            }, { sort: { nextAttemptAt: 1, receivedAt: 1 }, projection: { _id: 0, receivedAt: 1 } });
            logger.info('[worker] Payment inbox snapshot', { ...result, dueAgeMs: oldest ? Date.now() - oldest.receivedAt.valueOf() : 0 });
            return result.processed + result.retried + result.review >= 10;
        }
        case 'billing': {
            if (!billingEnabled()) return false;
            const [{ processLocalBillingMaintenance }, { dodoPaymentProvider }, { processArchiveRecovery }] = await Promise.all([
                import('@/lib/billing-runtime/billing-maintenance'), import('@/lib/billing-runtime/dodo-payment-provider'), import('@/lib/billing-runtime/archive-recovery'),
            ]);
            const db = await getMongoDb();
            const result = await processLocalBillingMaintenance(db, [dodoPaymentProvider.loadWorker]);
            await processArchiveRecovery(db);
            if (result.status >= 500) throw new Error('Billing maintenance did not complete.');
            return false;
        }
        case 'support': {
            const { processSupportMessages } = await import('@/lib/support-message-queue');
            const result = await processSupportMessages();
            return result.sent + result.retried + result.failed + result.review >= 5;
        }
        case 'exports': {
            const [{ wakeExportJobs }, { cleanupExpiredExports }] = await Promise.all([
                import('@/lib/export-processor/dispatch'), import('@/lib/export-processor/cleanup'),
            ]);
            await wakeExportJobs();
            await cleanupExpiredExports(3);
            return false;
        }
        case 'retention': {
            const { processRecordingRetention } = await import('@/lib/db/recordings/retention-worker');
            return (await processRecordingRetention()).more;
        }
        case 'digest': {
            const { processActivityDigest } = await import('@/lib/email/digest-worker');
            return (await processActivityDigest()).more;
        }
    }
}

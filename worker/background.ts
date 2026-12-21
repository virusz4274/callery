import { randomUUID } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import { dodoConnectionRequested } from '@/lib/billing-runtime/dodo-settings';
import { getMongoDb } from '@/lib/mongodb';
import { billingEnabled } from '@/lib/config';
import { logger } from '@/lib/logger';
import type { CalleryWorkerBindings, MaintenanceTask, WorkerJobMessage } from '@/lib/worker-bindings';

interface QueueDelivery {
    body: unknown;
    ack(): void;
    retry(): void;
}

const maintenanceTasks: readonly MaintenanceTask[] = ['ingestion', 'uploads', 'payment-events', 'billing', 'postpaid-usage', 'support', 'exports', 'retention', 'digest'];

function backgroundJob(body: unknown): WorkerJobMessage | undefined {
    if (!body || typeof body !== 'object' || !('task' in body)) return;
    if (body.task === 'recordings') {
        const fillCapacity = 'fillCapacity' in body && body.fillCapacity === true;
        const recoverCallbacks = fillCapacity && 'recoverCallbacks' in body && body.recoverCallbacks === true;
        return { task: 'recordings', ...(fillCapacity ? { fillCapacity: true } : {}), ...(recoverCallbacks ? { recoverCallbacks: true } : {}) };
    }
    const task = maintenanceTasks.find(value => value === body.task);
    return task ? { task } : undefined;
}

export function scheduledTasks(now: Date): MaintenanceTask[] {
    const minute = now.getUTCMinutes();
    const hour = now.getUTCHours();
    const tasks: MaintenanceTask[] = [];
    if (minute % 5 === 0) tasks.push('ingestion', 'uploads');
    if (minute % 5 === 1) tasks.push('payment-events');
    if (minute % 5 === 2) tasks.push('billing');
    if (minute % 5 === 3) tasks.push('support');
    if (minute % 5 === 4) tasks.push('exports');
    if (hour === 3 && minute % 15 === 7) tasks.push('retention');
    if (hour >= 8 && minute === 8 && (now.getUTCDay() === 1 || now.getUTCDate() === 1)) tasks.push('digest');
    return tasks;
}

function maintenanceTaskEnabled(task: MaintenanceTask): boolean {
    if (task === 'billing') return billingEnabled();
    if (task === 'payment-events' || task === 'postpaid-usage') return billingEnabled() && dodoConnectionRequested();
    return true;
}

export async function publishScheduledTasks(bindings: CalleryWorkerBindings, scheduledTime: number) {
    const queue = bindings.MAINTENANCE_QUEUE;
    if (!queue) return;
    const tasks = scheduledTasks(new Date(scheduledTime));
    tasks.push('postpaid-usage');
    await Promise.all(tasks.filter(maintenanceTaskEnabled).map(task => queue.send({ task })));
}

export async function consumeWorkerJobs(messages: readonly QueueDelivery[], bindings: CalleryWorkerBindings,
    run: (job: WorkerJobMessage, bindings: CalleryWorkerBindings) => Promise<boolean> = runWorkerJob) {
    for (const message of messages) {
        const job = backgroundJob(message.body);
        if (!job) { message.ack(); continue; }
        const { task } = job;
        try {
            const more = await run(job, bindings);
            if (more && !(job.task === 'recordings' && job.fillCapacity)) {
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

async function runWorkerJob(job: WorkerJobMessage, bindings: CalleryWorkerBindings): Promise<boolean> {
    if (job.task === 'recordings') {
        const { dispatchTranscriptionJobs, materializeBatchJobs } = await import('@/lib/integrations/jobs');
        if (!job.fillCapacity) return (await dispatchTranscriptionJobs(1)) > 0;
        const queue = bindings.RECORDING_QUEUE;
        if (!queue) return false;
        const [{ publishRecordingWork }, { readProcessingCoordinator }] = await Promise.all([
            import('@/lib/integrations/dispatch-wake'), import('@/lib/processing-coordinator'),
        ]);
        const db = await getMongoDb();
        const { limits } = await readProcessingCoordinator(db);
        await materializeBatchJobs(db, limits.active);
        await publishRecordingWork(queue, { db, recoverCallbacks: job.recoverCallbacks });
        return false;
    }

    const { task } = job;
    if (!maintenanceTaskEnabled(task)) return false;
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
        const result = await runMaintenanceTask(task, bindings);
        const field = typeof result === 'boolean' || !result.failed ? 'lastSucceededAt' : 'lastFailedAt';
        await runs.updateOne(fence, { $max: { [field]: new Date() }, $unset: { lease: '' } });
        return typeof result === 'boolean' ? result : result.more;
    } catch (error) {
        await runs.updateOne(fence, { $max: { lastFailedAt: new Date() }, $unset: { lease: '' } });
        throw error;
    }
}

async function runMaintenanceTask(task: MaintenanceTask, bindings: CalleryWorkerBindings): Promise<boolean | { more: boolean; failed: boolean }> {
    switch (task) {
        case 'ingestion': {
            const [{ repairTranscriptionQueue }, { readProcessingCoordinator }] = await Promise.all([
                import('@/lib/integrations/jobs'), import('@/lib/processing-coordinator'),
            ]);
            const db = await getMongoDb();
            await repairTranscriptionQueue(db);
            const queue = bindings.RECORDING_QUEUE;
            if (queue) await queue.send({ task: 'recordings', fillCapacity: true, recoverCallbacks: true });
            const oldest = await db.collection<{ createdAt: Date }>('integration_jobs').findOne({ state: 'pending' },
                { sort: { createdAt: 1 }, projection: { _id: 0, createdAt: 1 } });
            const coordinator = await readProcessingCoordinator(db);
            logger.info('[worker] Recording queue snapshot', { pendingAgeMs: oldest ? Date.now() - oldest.createdAt.valueOf() : 0,
                active: coordinator.activeCount, providerWaits: coordinator.providerWaitCount });
            return false;
        }
        case 'uploads': {
            const { processUploadMaintenance } = await import('@/lib/integrations/worker');
            const result = await processUploadMaintenance(5, await getMongoDb());
            if (result.recovered > 0) {
                await bindings.RECORDING_QUEUE?.send({ task: 'recordings' }).catch(() => {
                    logger.warn('[worker] Recording wake failed after upload recovery. Scheduled recovery remains available.');
                });
            }
            if (result.failed) logger.warn('[worker] Upload maintenance failures.', result);
            return { more: result.more, failed: result.failed > 0 };
        }
        case 'payment-events': {
            const [{ processPaymentInbox }, { createDodoSettlementAdapter }] = await Promise.all([
                import('@/lib/billing-runtime/reconciliation'), import('@/lib/billing-runtime/provider-resolver'),
            ]);
            const db = await getMongoDb();
            const result = await processPaymentInbox(db, createDodoSettlementAdapter());
            const oldest = await db.collection<{ receivedAt: Date }>('billing_provider_event_inbox').findOne({ status: 'pending',
                nextAttemptAt: { $lte: new Date() }, discoveryPartition: { $exists: false },
            }, { sort: { nextAttemptAt: 1, receivedAt: 1 }, projection: { _id: 0, receivedAt: 1 } });
            logger.info('[worker] Payment inbox snapshot', { ...result, dueAgeMs: oldest ? Date.now() - oldest.receivedAt.valueOf() : 0 });
            return result.processed + result.retried + result.review >= 10;
        }
        case 'billing': {
            const [{ processLocalBillingMaintenance }, { dodoPaymentProvider }, { processArchiveRecovery }] = await Promise.all([
                import('@/lib/billing-runtime/billing-maintenance'), import('@/lib/billing-runtime/dodo-payment-provider'), import('@/lib/billing-runtime/archive-recovery'),
            ]);
            const db = await getMongoDb();
            const result = await processLocalBillingMaintenance(db, [dodoPaymentProvider.loadWorker]);
            await processArchiveRecovery(db);
            if (result.status >= 500) throw new Error('Billing maintenance did not complete.');
            return false;
        }
        case 'postpaid-usage': {
            const { runPostpaidUsageWorker } = await import('@/lib/billing-runtime/postpaid-usage-worker');
            const result = await runPostpaidUsageWorker(await getMongoDb());
            if (result.failed) {
                logger.warn('[worker] Dodo postpaid collection needs attention.', result);
            }
            return { more: result.more, failed: result.failed > 0 };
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
            const result = await processRecordingRetention();
            return { more: result.more, failed: result.failed > 0 || result.purgeFailed > 0 };
        }
        case 'digest': {
            const { processActivityDigest } = await import('@/lib/email/digest-worker');
            const result = await processActivityDigest(new Date(), 20, async delaySeconds => {
                if (!bindings.MAINTENANCE_QUEUE) throw new Error('Digest retry requires a maintenance queue.');
                await bindings.MAINTENANCE_QUEUE.send({ task: 'digest' }, { delaySeconds });
            });
            if (result.failed) logger.warn('[worker] Activity digest delivery failures.', result);
            return { more: result.more, failed: result.failed > 0 };
        }
    }
}

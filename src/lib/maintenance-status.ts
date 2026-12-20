import type { Db, Document } from 'mongodb';
import { workerBindings } from './worker-bindings';
import { IntegrationCollections } from '@/lib/integrations/database';
import { logger } from '@/lib/logger';
import { Collections, getMongoDb } from '@/lib/mongodb';

const schedules = [
    { task: 'ingestion', overdueAfterMs: 15 * 60_000 },
    { task: 'uploads', overdueAfterMs: 15 * 60_000 },
    { task: 'retention', overdueAfterMs: 26 * 60 * 60_000 },
] as const;

type MaintenanceTask = typeof schedules[number]['task'];
type Run = { _id: MaintenanceTask; lastSucceededAt?: Date; lastFailedAt?: Date };
type RunState = 'healthy' | 'overdue' | 'failed' | 'unknown';

export async function recordMaintenanceResult(task: MaintenanceTask, succeeded: boolean) {
    try {
        const db = await getMongoDb();
        const field = succeeded ? 'lastSucceededAt' : 'lastFailedAt';
        await db.collection<Run>('worker_task_runs').updateOne({ _id: task }, {
            $max: { [field]: new Date() },
        }, { upsert: true });
    } catch {
        logger.warn(`[maintenance] Could not save the ${task} scheduler result.`);
    }
}

export async function readMaintenanceStatus(db: Db, now = new Date()) {
    // Node combines dispatch and uploads in the ingestion run. Workers schedule them separately.
    const active = schedules.filter(({ task }) => task !== 'uploads' || !!workerBindings());
    const runs = await db.collection<Run>('worker_task_runs').find({ _id: { $in: active.map(({ task }) => task) } }, {
        projection: { _id: 1, lastSucceededAt: 1, lastFailedAt: 1 }, maxTimeMS: 1000,
    }).toArray();

    return active.map(({ task, overdueAfterMs }) => {
        const run = runs.find(row => row._id === task);
        const lastSucceededAt = run?.lastSucceededAt ?? null;
        const lastFailedAt = run?.lastFailedAt ?? null;
        let state: RunState = 'unknown';
        if (lastFailedAt && (!lastSucceededAt || lastFailedAt > lastSucceededAt)) state = 'failed';
        else if (lastSucceededAt) state = now.valueOf() - lastSucceededAt.valueOf() > overdueAfterMs ? 'overdue' : 'healthy';
        return { task, state, lastSucceededAt: lastSucceededAt?.toISOString() ?? null, lastFailedAt: lastFailedAt?.toISOString() ?? null };
    });
}

const backlogCountLimit = 1_000;

async function readBacklog(db: Db, collection: string, filter: Document, orderedBy: string) {
    const backlog = await db.collection(collection).aggregate<{ count: number; oldestAt: Date }>([
        { $match: filter },
        { $sort: { [orderedBy]: 1 } },
        { $limit: backlogCountLimit + 1 },
        { $group: { _id: null, count: { $sum: 1 }, oldestAt: { $first: `$${orderedBy}` } } },
    ], { maxTimeMS: 1000 }).next();
    const count = backlog?.count ?? 0;
    return { count: Math.min(count, backlogCountLimit), more: count > backlogCountLimit, oldestAt: backlog?.oldestAt?.toISOString() ?? null };
}

export async function readProcessingBacklog(db: Db) {
    return readBacklog(db, IntegrationCollections.jobs, { state: 'pending' }, 'createdAt');
}

export async function readDeletionBacklog(db: Db) {
    return readBacklog(db, Collections.RECORDINGS, { 'apiDeletion.requestedAt': { $type: 'date' } }, 'apiDeletion.requestedAt');
}

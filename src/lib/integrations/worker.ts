import { Collections } from '@/lib/mongodb';
import type { Db, Filter, Sort } from 'mongodb';
import { IntegrationCollections, integrationDb } from './database';
import { cleanupUpload, completeUpload, UPLOAD_MAINTENANCE_RETRY_MS, type UploadSession } from './uploads';
import { processTranscriptionJobs } from './jobs';
import { repairSearchMetadata } from '@/lib/search/passages';
import { processRecordingDeletions } from './recording-deletions';

export async function processUploadMaintenance(limit = 20, database?: Db) {
    const db = database ?? await integrationDb();
    const uploads = db.collection<UploadSession>(IntegrationCollections.uploads);
    const now = new Date();
    const due = { maintenanceRetryAt: { $not: { $gt: now } } };
    const terminalStates: UploadSession['state'][] = ['completed', 'cancelled', 'expired'];
    let recovered = 0, cleaned = 0, failed = 0, more = false;

    // Each stage gets a bounded page even when another has a large backlog.
    const page = async (filter: Filter<UploadSession>, sort: Sort) => {
        const rows = await uploads.find({ ...filter, ...due }).sort(sort).limit(limit + 1).toArray();
        more ||= rows.length > limit;
        return rows.slice(0, limit);
    };
    const defer = (session: UploadSession) => uploads.updateOne({ _id: session._id, state: session.state, leaseUntil: session.leaseUntil,
        cleanupPending: session.cleanupPending }, { $max: { maintenanceRetryAt: new Date(Date.now() + UPLOAD_MAINTENANCE_RETRY_MS) } });
    const visit = async (sessions: UploadSession[], work: (session: UploadSession) => Promise<void>) => {
        for (const session of sessions) {
            try { await work(session); }
            catch { failed++; await defer(session); }
        }
    };

    const expiredFilter: Filter<UploadSession> = { state: { $in: ['initializing', 'uploading'] }, expiresAt: { $lte: now }, leaseUntil: { $lte: now }, ...due };
    const expired = await page(expiredFilter, { expiresAt: 1 });
    if (expired.length) await uploads.updateMany({ ...expiredFilter, _id: { $in: expired.map(session => session._id) } }, { $set: { state: 'expired', cleanupPending: true } });

    await visit(await page({ state: 'finalizing', leaseUntil: { $lte: now } }, { expiresAt: 1 }), async session => {
        await completeUpload(session, db);
        recovered++;
    });
    await visit(await page({ cleanupPending: true, state: { $in: terminalStates }, leaseUntil: { $lte: now } }, { expiresAt: 1 }), async session => {
        await cleanupUpload(session, db);
        // A still-valid mobile PUT can recreate staging; wait before sweeping it again.
        if (session.mode === 'mobile') await defer(session);
        cleaned++;
    });

    // Keep deduplication keys for at least seven days. Keep sessions/receipts
    // until cleanup has completed. Settled receipts compact after one day so a
    // busy CRM cannot grow a user's MongoDB document without bound.
    const oldKeysFilter: Filter<UploadSession> = { createdAt: { $lt: new Date(+now - 7 * 86400_000) }, state: 'completed', cleanupPending: false, requestKey: { $type: 'string' }, ...due };
    const oldKeys = await page(oldKeysFilter, { createdAt: 1 });
    if (oldKeys.length) await uploads.updateMany({ ...oldKeysFilter, _id: { $in: oldKeys.map(session => session._id) } }, { $unset: { requestKey: '' } });
    const settled = await page({ state: 'completed', cleanupPending: false,
        completedAt: { $lt: new Date(+now - 86400_000) }, receiptCompacted: { $in: [null, false] } }, { completedAt: 1 });
    await visit(settled, async session => {
        await db.collection(Collections.USERS).updateOne({ authSubject: session.owner }, { $unset: { [`uploadReceipts.${session._id}`]: '' } });
        await uploads.updateOne({ _id: session._id, state: 'completed' }, { $set: { receiptCompacted: true } });
    });
    const old = await page({ createdAt: { $lt: new Date(+now - 30 * 86400_000) }, state: { $in: terminalStates }, cleanupPending: false }, { createdAt: 1 });
    await visit(old, async session => {
        await db.collection(Collections.USERS).updateOne({ authSubject: session.owner }, { $unset: { [`uploadReceipts.${session._id}`]: '' } });
        await uploads.deleteOne({ _id: session._id, cleanupPending: false });
    });
    const deletions = await processRecordingDeletions(db, Math.min(5, limit));
    const metadata = await repairSearchMetadata(db, Math.min(10, limit));
    return { recovered, cleaned, failed: failed + deletions.failed + metadata.failed, more: more || deletions.more || metadata.more };
}

export async function processIngestion(limit = 20, database?: Db) {
    const db = database ?? await integrationDb();
    const { recovered, cleaned, failed } = await processUploadMaintenance(limit, db);
    const { processRecordingWebhooks } = await import('./recording-webhooks');
    const [transcriptionJobs, recordingWebhooks] = await Promise.all([
        processTranscriptionJobs(undefined, db), processRecordingWebhooks(db),
    ]);
    return { recovered, cleaned, failed, transcriptionJobs, recordingWebhooks };
}

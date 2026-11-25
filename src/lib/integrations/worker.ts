import { Collections } from '@/lib/mongodb';
import type { Db } from 'mongodb';
import { IntegrationCollections, integrationDb } from './database';
import { cleanupUpload, completeUpload, resumeStorageFundingUploads, type UploadSession } from './uploads';
import { processTranscriptionJobs } from './jobs';

export async function processUploadMaintenance(limit = 20, database?: Db) {
    const db = database ?? await integrationDb(); const uploads = db.collection<UploadSession>(IntegrationCollections.uploads);
    const now = new Date();
    const expiredFilter = { state: { $in: ['initializing', 'uploading'] as UploadSession['state'][] }, expiresAt: { $lte: now }, leaseUntil: { $lte: now } };
    const expired = await uploads.find(expiredFilter).sort({ expiresAt: 1 }).limit(limit).project<Pick<UploadSession, '_id'>>({ _id: 1 }).toArray();
    if (expired.length) await uploads.updateMany({ ...expiredFilter, _id: { $in: expired.map(session => session._id) } }, { $set: { state: 'expired', cleanupPending: true } });
    let recovered = 0; let cleaned = 0; let failed = await resumeStorageFundingUploads(db, limit, now);
    const pending = await uploads.find({ $or: [{ state: 'finalizing', leaseUntil: { $lte: now } }, { cleanupPending: true, state: { $in: ['completed', 'cancelled', 'expired'] }, leaseUntil: { $lte: now } }] }).limit(limit).toArray();
    for (const session of pending) {
        try {
            if (session.state === 'finalizing') { await completeUpload(session, db); recovered++; }
            else { await cleanupUpload(session, db); cleaned++; }
        } catch { failed++; }
    }
    // Keep deduplication keys for at least seven days. Keep sessions/receipts
    // until cleanup has completed. Settled receipts compact after one day so a
    // busy CRM cannot grow a user's MongoDB document without bound.
    const oldKeysFilter = { createdAt: { $lt: new Date(now.valueOf() - 7 * 86400_000) }, state: 'completed' as const, cleanupPending: false, requestKey: { $exists: true } };
    const oldKeys = await uploads.find(oldKeysFilter).limit(limit).project<Pick<UploadSession, '_id'>>({ _id: 1 }).toArray();
    if (oldKeys.length) await uploads.updateMany({ ...oldKeysFilter, _id: { $in: oldKeys.map(session => session._id) } }, { $unset: { requestKey: '' } });
    const settled = await uploads.find({ state: 'completed', cleanupPending: false, completedAt: { $lt: new Date(now.valueOf() - 86400_000) }, receiptCompacted: { $ne: true } }).limit(limit).toArray();
    for (const session of settled) {
        await db.collection(Collections.USERS).updateOne({ authSubject: session.owner }, { $unset: { [`uploadReceipts.${session._id}`]: '' } });
        await db.collection<UploadSession>(IntegrationCollections.uploads).updateOne({ _id: session._id, state: 'completed' }, { $set: { receiptCompacted: true } });
    }
    const old = await uploads.find({ createdAt: { $lt: new Date(Date.now() - 30 * 86400_000) }, state: { $in: ['completed', 'cancelled', 'expired'] }, cleanupPending: false }).limit(limit).toArray();
    for (const session of old) {
        await db.collection(Collections.USERS).updateOne({ authSubject: session.owner }, { $unset: { [`uploadReceipts.${session._id}`]: '' } });
        await uploads.deleteOne({ _id: session._id, cleanupPending: false });
    }
    return { recovered, cleaned, failed };
}

export async function processIngestion(limit = 20, database?: Db) {
    const db = database ?? await integrationDb();
    const result = await processUploadMaintenance(limit, db);
    return { ...result, transcriptionJobs: await processTranscriptionJobs(undefined, db) };
}

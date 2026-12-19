import { ObjectId, type Db } from 'mongodb';
import { mutateBillingAccount } from '@/lib/billing-runtime/account-ledger';
import { deleteRecordingWithBillingProof } from '@/lib/billing-runtime/erased-usage-delivery';
import { capturePostpaidStorageOpening } from '@/lib/billing-runtime/local-usage-ledger';
import { recalculateContactStats } from '@/lib/db/contacts';
import { removeRecordingDerivedData } from '@/lib/db/recording-derived-data';
import type { AdminLog, Recording } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { recordingRetentionCutoff } from '@/lib/db/recordings/retention';
import { getTeamSettings } from '@/lib/team-settings';
import { ApiError } from './contracts';
import { IntegrationCollections, integrationDb } from './database';
import { ingestionStorage } from './storage';
import { requireScope, type ApiActor } from './tokens';
import type { UploadSession } from './uploads';

const deletionLeaseMs = 10 * 60_000;
const deletionRetryMs = 60_000;

export async function requestRecordingDeletion(actor: ApiActor, id: string, database?: Db) {
    requireScope(actor, 'recordings:delete');
    if (actor.principal.kind !== 'api-key') throw new ApiError(403, 'api_key_required', 'Use an API key to delete recordings.');
    if (!/^[a-f\d]{24}$/i.test(id)) throw new ApiError(404, 'not_found', 'Recording not found.');
    id = id.toLowerCase();
    const db = database ?? await integrationDb();
    if ((await getTeamSettings(db)).enabled && actor.user.role !== 'admin') {
        throw new ApiError(403, 'forbidden', 'Only the company administrator can delete company recordings.');
    }
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const owned = { _id: new ObjectId(id), authSubject: actor.principal.owner };
    const recording = await recordings.findOne(owned, { projection: { ingestionId: 1, apiDeletion: 1 } });
    if (recording?.apiDeletion) return { id, state: 'pending' as const };
    if (recording) await requireFinalized(db, recording);
    const now = new Date();
    if (recording) await recordings.updateOne({ ...owned, apiDeletion: { $exists: false } }, {
        $set: { apiDeletion: {
            requestedAt: now, retryAt: now, auditId: new ObjectId(), actorId: actor.user._id.toHexString(),
            actorEmail: actor.user.email, tokenId: actor.principal.credentialId,
        }, updatedAt: now },
    });
    const pending = await recordings.findOne({ ...owned, apiDeletion: { $exists: true } }, { projection: { _id: 1 } });
    // Completed deletion, an unknown ID, and another owner's recording have
    // the same response, including after the recording document has gone away.
    return { id, state: pending ? 'pending' as const : 'deleted' as const };
}

async function requireFinalized(db: Db, recording: Pick<Recording, 'ingestionId'>) {
    if (recording.ingestionId && await db.collection<UploadSession>(IntegrationCollections.uploads)
        .findOne({ _id: recording.ingestionId, state: { $in: ['initializing', 'uploading', 'finalizing'] } }, { projection: { _id: 1 } })) {
        throw new ApiError(409, 'upload_busy', 'The recording is still being finalized. Retry shortly.', 5);
    }
}

type Source = { channel: 'browser'; actorId: string; actorEmail: string } | { channel: 'retention' };

/** The caller checks browser permissions. Install the same durable intent used by
 * ingestion maintenance before touching storage, then attempt just this row. */
export async function deleteSelectedRecording(db: Db, recording: Pick<Recording, '_id' | 'authSubject' | 'r2Key'>, source: Source) {
    const { _id, authSubject, r2Key } = recording;
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const owned = { _id, authSubject, r2Key };
    const current = await recordings.findOne(owned, { projection: { ingestionId: 1, apiDeletion: 1 } });
    if (!current) return 'absent';
    if (current.apiDeletion) return 'pending';
    try { await requireFinalized(db, current); }
    catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (source.channel === 'retention') await recordings.updateOne(owned, { $set: { retentionRetryAt: new Date(Date.now() + deletionRetryMs) } });
        return 'busy';
    }
    const now = new Date();
    const cutoff = source.channel === 'retention' ? await recordingRetentionCutoff(db, authSubject, now) : null;
    if (source.channel === 'retention' && !cutoff) return 'skipped';
    const intent = source.channel === 'browser' ? source : { ...source, actorId: 'system', actorEmail: '' };
    const claim = await recordings.updateOne({ ...owned, apiDeletion: { $exists: false }, ...(cutoff && { recordedAt: { $lt: cutoff } }) },
        { $set: { apiDeletion: { ...intent, requestedAt: now, retryAt: now, auditId: new ObjectId() }, updatedAt: now } });
    if (!claim.matchedCount) return 'skipped';
    const result = await processRecordingDeletions(db, 1, _id);
    return result.deleted ? 'deleted' : 'pending';
}

export async function processRecordingDeletions(db: Db, limit = 5, selected?: ObjectId) {
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const now = new Date();
    const due = { ...(selected && { _id: selected }), 'apiDeletion.retryAt': { $lte: now } };
    const result = { deleted: 0, failed: 0, more: false };
    for (let index = 0; index < limit; index++) {
        const until = new Date(Date.now() + deletionLeaseMs);
        const recording = await recordings.findOneAndUpdate(due, { $set: { 'apiDeletion.retryAt': until } }, {
            sort: { 'apiDeletion.retryAt': 1, _id: 1 }, returnDocument: 'after',
        });
        if (!recording) return result;
        const id = recording._id.toHexString();
        const owner = recording.authSubject;
        const claimed = { _id: recording._id, authSubject: owner, 'apiDeletion.retryAt': until };
        const intent = recording.apiDeletion!;
        try {
            // Recheck delayed work before the first storage request. Once sent,
            // an ambiguous storage result must be retried to completion.
            if (intent.channel === 'retention' && !intent.storageStartedAt) {
                const cutoff = await recordingRetentionCutoff(db, owner, new Date());
                if (!cutoff || !(recording.recordedAt < cutoff)) {
                    await recordings.updateOne(claimed, { $unset: { apiDeletion: '' } });
                    continue;
                }
                if (!(await recordings.updateOne(claimed, { $set: { 'apiDeletion.storageStartedAt': new Date() } })).matchedCount) continue;
            }
            await db.collection<AdminLog>(Collections.ADMIN_LOGS).updateOne({ _id: intent.auditId }, { $setOnInsert: {
                adminId: intent.actorId, adminEmail: intent.actorEmail, action: 'RECORDING_DELETE', targetType: 'RECORDING',
                targetId: id, details: { channel: intent.channel ?? 'integration', state: 'requested', ...(intent.tokenId && { tokenId: intent.tokenId }) }, createdAt: intent.requestedAt,
            } }, { upsert: true });
            await ingestionStorage.remove(recording.r2Key);
            await removeRecordingDerivedData([id], owner, db);
            if (await db.collection(Collections.USERS).findOne({ authSubject: owner }, { projection: { _id: 1 } })) {
                await mutateBillingAccount(owner, async (account, user) => {
                    if (account.apiRecordingDeletions?.[id] || !await recordings.findOne(claimed, { projection: { _id: 1 } })) return;
                    if (user.localBilling?.terms.postpaid) capturePostpaidStorageOpening(account, user, new Date());
                    user.storageUsed = Math.max(0, (user.storageUsed ?? 0) - recording.fileSize);
                    user.totalRecordings = Math.max(0, (user.totalRecordings ?? 0) - 1);
                    user.totalDuration = Math.max(0, (user.totalDuration ?? 0) - recording.duration);
                    (account.apiRecordingDeletions ??= {})[id] = new Date();
                }, db);
            }
            if (recording.contactId) await recalculateContactStats(recording.contactId, owner, db, true);
            // Send the persisted event only after the recording is gone. A retry
            // can safely repeat the enqueue if erasure was interrupted here.
            const { enqueueRecordingDeletionWebhook } = await import('./recording-webhooks');
            await enqueueRecordingDeletionWebhook(db, { owner, recordingId: id, occurredAt: new Date() });
            const deleted = await deleteRecordingWithBillingProof(db, owner, recording._id, until);
            if (deleted === undefined) throw new Error('Recording erasure needs another attempt.');
            if (deleted) result.deleted++;
        } catch {
            result.failed++;
            await recordings.updateOne(claimed, { $set: { 'apiDeletion.retryAt': new Date(Date.now() + deletionRetryMs) } });
        }
    }
    result.more = !!await recordings.findOne(due, { projection: { _id: 1 } });
    return result;
}

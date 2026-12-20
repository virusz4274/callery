import { ObjectId, type Db } from 'mongodb';
import type { ExportJob, User } from '@/lib/db/types';
import { getLatestExportJob } from '@/lib/db/export-jobs';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { isRetryableExportFailure } from './errors';
import { verifyCheckpointParts } from './object-lifecycle';
import { getExportSourceSnapshot, getRecoveryExport } from './policy';

export type ExportRetryAvailability = { retryAvailable: boolean; retryUnavailableReason?: string };

export class ExportRetryUnavailableError extends Error {}

const freshExportGuidance = 'Request a new export when the next fresh export window opens. Individual recording downloads remain available.';

export function failedExportAttempts(job: ExportJob): number {
    return job.generationAttempts;
}

function checkpointIsCoherent(job: ExportJob): boolean {
    const { checkpoint, parts, processedRecordings, totalRecordings } = job;
    if (!checkpoint || !Array.isArray(parts) || !Number.isSafeInteger(processedRecordings) || processedRecordings < 0
        || !Number.isSafeInteger(totalRecordings) || totalRecordings < processedRecordings
        || checkpoint.nextPartNumber !== parts.length + 1) return false;
    if (processedRecordings === 0) {
        if (parts.length || checkpoint.cursorId || checkpoint.cursorRecordedAt) return false;
    } else if (!parts.length || !checkpoint.cursorId || !ObjectId.isValid(checkpoint.cursorId)
        || !(checkpoint.cursorRecordedAt instanceof Date) || !Number.isFinite(checkpoint.cursorRecordedAt.getTime())) return false;
    const prefix = `exports/${job.authSubject}/${job._id.toString()}/`;
    return new Set(parts.map(part => part.key)).size === parts.length
        && parts.every(part => typeof part.key === 'string' && part.key.startsWith(prefix) && Number.isSafeInteger(part.size) && part.size > 0);
}

function partialArchive(job: ExportJob) {
    return job.status === 'completed' && job.parts.some(part => part.missingAudio);
}

function basicRetryReason(job: ExportJob, now = new Date()): string | undefined {
    if (job.status !== 'failed' && !partialArchive(job)) return 'This export is already queued, running, or complete.';
    const archiveReason = unavailableArchiveReason(job, now);
    if (archiveReason) return archiveReason;
    const attempts = failedExportAttempts(job);
    if (!Number.isSafeInteger(attempts) || attempts < 0 || attempts >= 2) return `This export has used its single retry. ${freshExportGuidance}`;
    if (partialArchive(job) && job.sourceRevision) return;
    if (!isRetryableExportFailure(job.failure)) return `This failure cannot be retried. ${freshExportGuidance}`;
    if (!job.sourceRevision || !checkpointIsCoherent(job)) return `This export cannot be safely resumed. ${freshExportGuidance}`;
    return undefined;
}

function unavailableArchiveReason(job: ExportJob, now = new Date()): string | undefined {
    if (job.cleanedAt || job.cleanupPending || job.abortedAt) return 'This archive is being removed and cannot be retried.';
    if (job.archiveExpiresAt <= now) return `This archive has expired. ${freshExportGuidance}`;
    return undefined;
}

async function retryIdentity(job: ExportJob, db: Db): Promise<{ user?: User; reason?: string }> {
    const user = await db.collection<User>(Collections.USERS).findOne({ authSubject: job.authSubject });
    if (!user || user.softDelete?.isDeleted || user.billingRecovery?.purgingAt || user.billingRecovery?.purgedAt) {
        return { reason: 'This archive is being removed and cannot be retried.' };
    }
    if (user.billingRecovery) {
        if (user.billingRecovery.purgeAt <= new Date()) return { reason: 'The recovery archive window has ended.' };
        if (await getRecoveryExport(job.authSubject, db) !== job._id.toString()) {
            return { reason: 'Use the recovery archive for the current billing window. Individual recording downloads remain available.' };
        }
    } else if ((await getLatestExportJob(job.authSubject, db))?._id.toString() !== job._id.toString()) {
        return { reason: 'Only the latest failed export can be retried.' };
    }
    return { user };
}

/** A duplicate request may return the same admitted retry, never an older archive. */
export async function assertQueuedExportRetryIdentity(job: ExportJob, db: Db): Promise<void> {
    const reason = unavailableArchiveReason(job) || (await retryIdentity(job, db)).reason;
    if (reason) throw new ExportRetryUnavailableError(reason);
}

/** Read-only UI eligibility; storage is verified by the explicit retry action. */
export async function getExportRetryAvailability(job: ExportJob, database?: Db): Promise<ExportRetryAvailability> {
    const unavailable = (reason: string): ExportRetryAvailability => ({ retryAvailable: false, retryUnavailableReason: reason });
    const reason = basicRetryReason(job);
    if (reason) return unavailable(reason);
    const db = database || await getMongoDb();
    const identity = await retryIdentity(job, db);
    if (identity.reason || !identity.user) return unavailable(identity.reason || 'This archive is unavailable.');
    if ((await getExportSourceSnapshot(job.authSubject, db)).revision !== job.sourceRevision) {
        return unavailable(`Recordings changed after this export was created. ${freshExportGuidance}`);
    }
    return { retryAvailable: true };
}

/** Call under the account's export request lease after authenticating the actor. */
export async function requeueFailedExport(job: ExportJob, actorSubject: string, db: Db, assertOwned: () => Promise<void>): Promise<void> {
    const availability = await getExportRetryAvailability(job, db);
    if (!availability.retryAvailable) throw new ExportRetryUnavailableError(availability.retryUnavailableReason);
    const rebuild = partialArchive(job);
    try { if (!rebuild) await verifyCheckpointParts(job, db); }
    catch { throw new ExportRetryUnavailableError(`The saved archive parts could not be verified. ${freshExportGuidance}`); }
    await assertOwned();
    const attempts = failedExportAttempts(job);
    const result = await db.collection<ExportJob>(Collections.EXPORT_JOBS).updateOne({
        _id: job._id, authSubject: job.authSubject, status: job.status, updatedAt: job.updatedAt,
        cleanupPending: { $ne: true }, abortedAt: { $exists: false }, cleanedAt: { $exists: false },
        generationAttempts: job.generationAttempts,
        archiveExpiresAt: { $gt: new Date() },
    }, {
        $set: { status: 'pending', requestedByAuthSubject: actorSubject, generationAttempts: attempts, updatedAt: new Date(),
            ...(rebuild ? { retainedParts: job.parts, parts: [], processedRecordings: 0, progress: 0, checkpoint: { nextPartNumber: 1 } } : {}) },
        $unset: { error: '', failure: '', workerToken: '', workerLeaseUntil: '', completedAt: '' },
    });
    if (!result.matchedCount) throw new ExportRetryUnavailableError('This export changed while its retry was being prepared. Refresh its status and try again.');
}

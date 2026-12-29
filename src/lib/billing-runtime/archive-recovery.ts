import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ObjectId, type Db, type Filter } from 'mongodb';
import type { User, Recording, ExportJob } from '@/lib/db/types';
import { removeAccountDerivedData } from '@/lib/db/recording-derived-data';
import { Collections } from '@/lib/mongodb';
import { deleteFromR2 } from '@/lib/r2';
import { removeStoredObjects } from '@/lib/storage-cleanup';
import { billingEnabled } from '@/lib/config';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import { eraseRecordingsWithBillingProof } from './erased-usage-delivery';
import { ensureRecoveryExport } from '@/lib/export-processor/recovery';
import { withExportRequestLease } from '@/lib/export-processor/policy';
import { revokeExportObjects } from '@/lib/export-processor/object-lifecycle';
import { cancelledSubscription, canFinishPaidRecovery, hasPendingArchiveWork, verifyCancellation } from './ended-subscription-recovery';
import type { LocalBillingWorkerConnection } from './worker-connection';

export const RECOVERY_DAYS = 30;
export const RECOVERY_WARNING_DAYS = [0, 23, 29] as const;
export function recoveryDeadline(start: Date): Date { return new Date(start.getTime() + RECOVERY_DAYS * 86400_000); }
export function recoveryWarningDays(start: Date, now: Date): number[] {
    return RECOVERY_WARNING_DAYS.filter(day => now.getTime() >= start.getTime() + day * 86400_000);
}

export function expiredTrialStart(user: User, now = new Date()): Date | undefined {
    return user.billingEntitlement?.source === 'trial' && user.trialEndsAt instanceof Date
        && Number.isFinite(user.trialEndsAt.getTime()) && user.trialEndsAt <= now ? user.trialEndsAt : undefined;
}
export function recoveryEntitlementFence(user: User): Filter<User> {
    return { _id: user._id, planKey: user.planKey, billingEntitlement: user.billingEntitlement ?? { $exists: false },
        trialEndsAt: user.trialEndsAt ?? { $exists: false }, localBilling: user.localBilling ?? { $exists: false },
        billingReview: user.billingReview ?? { $exists: false }, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true } };
}

/** Login, reads and export do not extend this clock. Billing configuration
 * outages alone do not authorize deleting a paid customer's archive. */
export async function processArchiveRecovery(db: Db, limit = 50, removeObject = deleteFromR2, connections: readonly LocalBillingWorkerConnection[] = []) {
    const users = db.collection<User>(Collections.USERS);
    const result = { started: 0, restored: 0, purged: 0, failed: 0 };
    if (!billingEnabled()) return result;
    const eligible: Filter<User> = {
        'billingEntitlement.source': 'trial',
        disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        localBilling: { $exists: false },
    };
    const recovering = await users.find({ ...eligible, billingRecovery: { $exists: true }, 'billingRecovery.purgedAt': { $exists: false } }).sort({ billingRecoveryCheckedAt: 1 }).limit(limit).toArray();
    const purged = await users.find({ ...eligible, 'billingRecovery.purgedAt': { $exists: true } }).sort({ billingRecoveryCheckedAt: 1 }).limit(10).toArray();
    const accounts = [...recovering, ...purged, ...await users.find({ ...eligible, billingRecovery: { $exists: false } }).sort({ billingRecoveryCheckedAt: 1 }).limit(limit).toArray()];
    for (let user of accounts) {
        try {
            await users.updateOne({ _id: user._id }, { $set: { billingRecoveryCheckedAt: new Date() } });
            if (hasBlockingBillingReview(user.billingReview)) throw new Error('Resolve billing review before changing archive retention.');
            const trialStart = expiredTrialStart(user);
            if (!trialStart && !user.billingRecovery?.purgingAt) {
                if (user.billingRecovery && user.trialEndsAt instanceof Date && user.trialEndsAt > new Date()) {
                    const restored = await users.updateOne({ ...recoveryEntitlementFence(user), billingRecovery: user.billingRecovery }, { $unset: { billingRecovery: '' } });
                    if (restored.modifiedCount) result.restored++;
                }
                continue;
            }
            if (!user.billingRecovery) {
                const start = trialStart || new Date();
                const started = await users.updateOne({ ...recoveryEntitlementFence(user), billingRecovery: { $exists: false } }, { $set: { billingRecovery: { startedAt: start, purgeAt: recoveryDeadline(start), warnings: [] } } });
                if (!started.modifiedCount) continue;
                user = (await users.findOne({ _id: user._id }))!;
                result.started++;
            }
            const recovery = user.billingRecovery!;
            await notifyArchiveRecovery(db, user, recovery);
            if (recovery.purgeAt > new Date() || recovery.purgedAt) continue;
            const latest = await users.findOne({ _id: user._id });
            if (!latest?.billingRecovery || latest.billingRecovery.startedAt.getTime() !== recovery.startedAt.getTime()
                || !expiredTrialStart(latest)) continue;
            if (hasBlockingBillingReview(latest.billingReview)) {
                throw new Error('Resolve billing review before claiming archive deletion.');
            }
            const claimed = await claimProviderTrialArchive(db, latest);
            if (!claimed) continue;
            const deletion = await deleteRecoveryArchive(db, user, removeObject);
            if (deletion === 'purged') result.purged++;
            if (deletion === 'failed') result.failed++;
        } catch { result.failed++; }
    }
    if (connections.some(connection => connection.collectionStatus === 'ready')) {
        const ended = await users.find({
            'billingEntitlement.source': 'subscription', 'localBilling.source': 'subscription', 'localBilling.state': 'ended',
            'localBilling.cancelAtPeriodEnd': true, 'billingRecovery.purgedAt': { $exists: false },
            disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true }, teamInvitationPending: { $ne: true },
        }).sort({ billingRecoveryCheckedAt: 1 }).limit(limit).toArray();
        for (const user of ended) {
            try {
                await users.updateOne({ _id: user._id }, { $set: { billingRecoveryCheckedAt: new Date() } });
                const outcome = await recoverCancelledSubscription(db, user, connections, removeObject);
                if (outcome !== 'deferred') result[outcome]++;
            } catch (error) { if (!(error instanceof BillingBusyError)) result.failed++; }
        }
    }
    return result;
}

/** Keep replacement checkout available until the irreversible claim. Every retry revalidates the same closed contract. */
async function recoverCancelledSubscription(db: Db, expected: User, connections: readonly LocalBillingWorkerConnection[], removeObject: typeof deleteFromR2) {
    const users = db.collection<User>(Collections.USERS);
    const recovery = expected.billingRecovery;
    const now = new Date();
    if (!cancelledSubscription(expected, now)) return 'deferred';
    if (recovery && recovery.purgeAt > now && recovery.exportJobId && recoveryWarningDays(recovery.startedAt, now).every(day => recovery.warnings.includes(day))) {
        return 'deferred';
    }
    return withBillingLease(db, expected.authSubject, async (user, owner): Promise<'started' | 'deferred' | 'purged' | 'failed'> => {
        const closed = cancelledSubscription(user, now);
        if (!closed || !user._id.equals(expected._id) || closed.account.contractId !== expected.localBilling?.contractId
            || !isDeepStrictEqual(user.billingRecovery, recovery) || await hasPendingArchiveWork(db, user)) return 'deferred';
        const fence = () => ({ ...billingFence(user, owner), ...recoveryEntitlementFence(user),
            teamInvitationPending: { $ne: true }, billingRecovery: user.billingRecovery ?? { $exists: false },
            billingAccount: user.billingAccount, uploadReservations: user.uploadReservations ?? { $exists: false } });
        if (!recovery) {
            if (!await verifyCancellation(user, now, connections)) return 'deferred';
            // Never backdate a paid customer's warning window after an outage.
            const startedAt = new Date();
            const next = { startedAt, purgeAt: recoveryDeadline(startedAt), warnings: [], endedContractId: closed.account.contractId };
            if (!(await users.updateOne(fence(), { $set: { billingRecovery: next } })).matchedCount) return 'deferred';
            await notifyArchiveRecovery(db, user, next);
            return 'started';
        }
        if (!(recovery.startedAt instanceof Date && recovery.purgeAt instanceof Date && recovery.startedAt >= closed.usage.closedAt!
            && recovery.purgeAt >= recoveryDeadline(recovery.startedAt))) return 'deferred';
        if (!recovery.purgingAt) await notifyArchiveRecovery(db, user, recovery);
        if (recovery.purgeAt > now || !RECOVERY_WARNING_DAYS.every(day => recovery.warnings.includes(day))) return 'deferred';
        return withExportRequestLease(user.authSubject, async (_db, assertOwned) => {
            if (!await canFinishPaidRecovery(db, user, now) || !await verifyCancellation(user, now, connections)
                || await hasPendingArchiveWork(db, user)) return 'deferred';
            await assertOwned();
            const purgingAt = recovery.purgingAt ?? new Date();
            const claimed = await users.findOneAndUpdate(fence(), { $set: { 'billingRecovery.purgingAt': purgingAt } }, { returnDocument: 'after' });
            if (!claimed) return 'deferred';
            return purgeClaimedArchive(db, claimed, owner, removeObject);
        }, db);
    });
}

/** A checkout claimed for a trial is not paid service. Keep unresolved purchases and the purge fence under the same lease. */
async function claimProviderTrialArchive(db: Db, expected: User) {
    try {
        return await withBillingLease(db, expected.authSubject, async (latest, owner) => {
            if (!expiredTrialStart(latest) || latest.localBilling
                || Object.keys(latest.uploadReservations || {}).length || !isDeepStrictEqual(recoveryEntitlementFence(expected), recoveryEntitlementFence(latest))
                || !isDeepStrictEqual(expected.billingRecovery, latest.billingRecovery) || !isDeepStrictEqual(expected.billingAccount, latest.billingAccount)) return false;
            const purchase = await findActiveProviderPurchase(latest.authSubject, db);
            if (purchase) return false;
            return Boolean((await db.collection<User>(Collections.USERS).updateOne({
                ...billingFence(latest, owner), ...recoveryEntitlementFence(latest), billingRecovery: latest.billingRecovery,
                billingAccount: latest.billingAccount ?? { $exists: false }, uploadReservations: latest.uploadReservations ?? { $exists: false },
            }, { $set: { 'billingRecovery.purgingAt': latest.billingRecovery?.purgingAt ?? new Date() } })).matchedCount);
        });
    } catch (error) {
        if (error instanceof BillingBusyError) return false;
        throw error;
    }
}

export async function notifyArchiveRecovery(db: Db, user: User, recovery: NonNullable<User['billingRecovery']>) {
    const users = db.collection<User>(Collections.USERS);
    if (!recovery.exportJobId && recovery.purgeAt > new Date()) {
        try { await ensureRecoveryExport(user.authSubject, db); } catch { /* Retention warnings and cleanup continue when export budget is unavailable. */ }
    }
    const now = new Date();
    const deadline = recovery.endedContractId && !recovery.finalWarningAt
        ? new Date(Math.max(+recovery.purgeAt, +now + 86400_000)) : recovery.purgeAt;
    for (const day of recoveryWarningDays(recovery.startedAt, now)) {
        if (recovery.warnings.includes(day)) continue;
        const id = new ObjectId(createHash('sha256').update(`${user.authSubject}:${recovery.startedAt.toISOString()}:${day}`).digest('hex').slice(0, 24));
        await db.collection(Collections.NOTIFICATIONS).updateOne({ _id: id }, { $setOnInsert: { userId: user._id, type: 'warning', title: 'Your archive needs billing recovery',
            message: `Restore billing or download your recordings before ${deadline.toISOString().slice(0, 10)}. Recordings and export archives will be removed after this deadline.`, link: '/settings?tab=billing', isRead: false, createdAt: now } }, { upsert: true });
        await users.updateOne({ _id: user._id, 'billingRecovery.startedAt': recovery.startedAt }, {
            $addToSet: { 'billingRecovery.warnings': day },
            ...(day === 29 && recovery.endedContractId ? { $set: { 'billingRecovery.finalWarningAt': now, 'billingRecovery.purgeAt': deadline } } : {}),
        });
    }
}

export async function deleteRecoveryArchive(db: Db, expected: User, removeObject: typeof deleteFromR2): Promise<'purged' | 'deferred' | 'failed'> {
    if (!expected.billingRecovery) return 'deferred';
    try {
        return await withBillingLease(db, expected.authSubject, async (user, owner) => {
            const recovery = user.billingRecovery;
            if (user.localBilling || user.billingEntitlement?.source !== 'trial' || recovery?.endedContractId
                || !recovery?.purgingAt || recovery.purgedAt || +recovery.startedAt !== +expected.billingRecovery!.startedAt
                || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending
                || hasBlockingBillingReview(user.billingReview)) return 'deferred';
            return purgeClaimedArchive(db, user, owner, removeObject);
        });
    } catch (error) {
        if (error instanceof BillingBusyError) return 'deferred';
        throw error;
    }
}

/** The user lease fences concurrent workers and replacement checkout through the final write. */
async function purgeClaimedArchive(db: Db, user: User, owner: string, removeObject: typeof deleteFromR2): Promise<'purged' | 'deferred' | 'failed'> {
    const users = db.collection<User>(Collections.USERS), scoped = { authSubject: user.authSubject };
    const fence = () => ({ ...billingFence(user, owner), billingRecovery: user.billingRecovery });
    const pendingExportKeys = await revokeExportObjects(user.authSubject, db);
    const recordings = await db.collection<Recording>(Collections.RECORDINGS).find(scoped).toArray();
    const exports = await db.collection<ExportJob>(Collections.EXPORT_JOBS).find(scoped).toArray();
    const failures = await removeStoredObjects([...recordings.map(recording => recording.r2Key), ...exports.flatMap(job => job.parts.map(part => part.key)), ...pendingExportKeys], removeObject);
    if (failures.length) return 'failed';
    if (!await users.findOne(fence(), { projection: { _id: 1 } })) return 'deferred';
    await removeAccountDerivedData(user.authSubject, db);
    const ids = recordings.map(recording => recording._id);
    if (user.localBilling || recordings.some(recording => recording.transcriptionReceipt)) {
        if (!(await eraseRecordingsWithBillingProof(db, user.authSubject, ids)).complete) return 'failed';
    } else await db.collection<Recording>(Collections.RECORDINGS).deleteMany({ ...scoped, _id: { $in: ids } });
    await db.collection<ExportJob>(Collections.EXPORT_JOBS).deleteMany({ ...scoped, _id: { $in: exports.map(job => job._id) } });
    await db.collection('search_embedding_cache').deleteMany({ subject: user.authSubject });
    if (!user.localBilling) {
        await db.collection('processing_execution_policies').deleteMany({ subject: user.authSubject });
        await db.collection('processing_provider_calls').deleteMany({ subject: user.authSubject });
    }
    await db.collection(Collections.CONTACTS).updateMany(scoped, { $set: { totalRecordings: 0, lastRecordingAt: null } });
    const completed = await users.updateOne(fence(), { $set: { storageUsed: 0, totalRecordings: 0, totalDuration: 0, 'billingRecovery.purgedAt': new Date() }, $unset: { uploadReservations: '', 'billingRecovery.purgingAt': '' } });
    return completed.matchedCount ? 'purged' : 'deferred';
}

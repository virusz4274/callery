import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ObjectId, type Db, type Filter } from 'mongodb';
import type { User, Recording, ExportJob } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { deleteFromR2 } from '@/lib/r2';
import { removeStoredObjects } from '@/lib/storage-cleanup';
import { billingEnabled } from '@/lib/config';
import { PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { hasBlockingFinancialReview, hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import { eraseRecordingsWithBillingProof } from './erased-usage-delivery';
import { ensureRecoveryExport } from '@/lib/export-processor/recovery';
import { revokeExportObjects } from '@/lib/export-processor/object-lifecycle';

interface LegacyArchiveAuthority {
    isInternal(user: User): boolean;
    hasUnpaidService(user: User): boolean;
    fundRetainedUsage(subject: string, db: Db): Promise<unknown>;
    restoreBeforePurge(subject: string, db: Db): Promise<boolean>;
}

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
        trialEndsAt: user.trialEndsAt ?? { $exists: false }, stripeCustomerId: user.stripeCustomerId ?? { $exists: false },
        stripeSubscriptionId: user.stripeSubscriptionId ?? { $exists: false }, pendingCheckout: user.pendingCheckout ?? { $exists: false },
        billingOperation: user.billingOperation ?? { $exists: false }, localBilling: user.localBilling ?? { $exists: false }, billingProviderSelection: user.billingProviderSelection ?? { $exists: false },
        billingMigrationWalletRetirement: user.billingMigrationWalletRetirement ?? { $exists: false },
        billingReview: user.billingReview ?? { $exists: false }, 'billingAccount.costReview': user.billingAccount?.costReview ?? { $exists: false }, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true } };
}

/** Login, reads and export do not extend this clock. Billing configuration
 * outages alone do not authorize deleting a paid customer's archive. */
export async function processArchiveRecovery(db: Db, limit = 50, removeObject = deleteFromR2, legacy?: LegacyArchiveAuthority) {
    const users = db.collection<User>(Collections.USERS);
    const result = { started: 0, restored: 0, purged: 0, failed: 0 };
    if (!billingEnabled()) return result;
    // Internal storage is an observable operator expense. Neither old customer
    // debt nor a missing customer cost catalog authorizes media deletion.
    if (legacy) for (const internal of await users.find({ planKey: 'internal', disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true } }).sort({ billingRecoveryCheckedAt: 1 }).limit(limit).toArray()) {
        if (!legacy.isInternal(internal)) continue;
        try {
            await users.updateOne({ _id: internal._id }, { $set: { billingRecoveryCheckedAt: new Date() } });
        } catch { result.failed++; }
    }
    const eligible: Filter<User> = {
        'billingEntitlement.source': legacy ? { $in: ['subscription', 'lifetime', 'trial'] } : 'trial',
        disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        localBilling: { $exists: false },
        billingMigrationWalletRetirement: { $exists: false },
        $or: [{ billingProviderSelection: { $exists: false } }, { billingProviderSelection: { $exists: true }, 'billingEntitlement.source': 'trial',
            stripeCustomerId: { $exists: false }, stripeSubscriptionId: { $exists: false } }],
        ...(!legacy ? {
            stripeCustomerId: { $exists: false }, stripeSubscriptionId: { $exists: false }, pendingCheckout: { $exists: false },
        } : {}),
    };
    const recovering = await users.find({ ...eligible, billingRecovery: { $exists: true }, 'billingRecovery.purgedAt': { $exists: false } }).sort({ billingRecoveryCheckedAt: 1 }).limit(limit).toArray();
    const purged = await users.find({ ...eligible, 'billingRecovery.purgedAt': { $exists: true } }).sort({ billingRecoveryCheckedAt: 1 }).limit(10).toArray();
    const accounts = [...recovering, ...purged, ...await users.find({ ...eligible, billingRecovery: { $exists: false } }).sort({ billingRecoveryCheckedAt: 1 }).limit(limit).toArray()];
    for (let user of accounts) {
        try {
            await users.updateOne({ _id: user._id }, { $set: { billingRecoveryCheckedAt: new Date() } });
            if (hasBlockingBillingReview(user.billingReview) || hasBlockingFinancialReview(user.billingAccount)) throw new Error('Resolve billing and cost review before changing archive retention.');
            const trialStart = expiredTrialStart(user);
            let unpaid = Boolean(trialStart || legacy?.hasUnpaidService(user));
            if (legacy && !unpaid && user.stripeSubscriptionStatus === 'active' && user.stripeMetering && !hasBlockingBillingReview(user.billingReview)) {
                try { await legacy.fundRetainedUsage(user.authSubject, db); }
                catch (error) {
                    // Only a funding refusal starts retention; a database outage,
                    // configuration problem or busy CAS must be retried safely.
                    if (error instanceof PrepaidFundingRequiredError) unpaid = true;
                    else throw error;
                }
            }
            if (!unpaid && !user.billingRecovery?.purgingAt) {
                if (user.billingRecovery && user.billingEntitlement?.source === 'trial' && user.trialEndsAt instanceof Date && user.trialEndsAt > new Date()) {
                    const restored = await users.updateOne({ ...recoveryEntitlementFence(user), billingRecovery: user.billingRecovery }, { $unset: { billingRecovery: '' } });
                    if (restored.modifiedCount) result.restored++;
                }
                if (legacy && user.billingRecovery && !hasBlockingBillingReview(user.billingReview) && user.stripeSubscriptionStatus === 'active' && user.stripeMetering) {
                    const restored = await users.updateOne({ _id: user._id, billingRecovery: user.billingRecovery, stripePaymentIssues: user.stripePaymentIssues ?? { $exists: false },
                        billingReview: user.billingReview ?? { $exists: false }, 'billingAccount.costReview': user.billingAccount?.costReview ?? { $exists: false } }, { $unset: { billingRecovery: '' } });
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
            const before = await users.findOne({ _id: user._id });
            if (!before || (trialStart && !expiredTrialStart(before))) continue;
            if (!recovery.purgingAt && trialStart && !before.stripeCustomerId) {
                if (before.stripeSubscriptionId || before.lifetimePurchase || before.billingOperation
                    || (before.pendingCheckout && !['expired', 'failed'].includes(before.pendingCheckout.phase))) throw new Error('Resolve the trial purchase result before deleting its archive.');
            } else if (!recovery.purgingAt) {
                if (!legacy) continue;
                if (await legacy.restoreBeforePurge(user.authSubject, db)) {
                    const restored = await users.updateOne({ _id: user._id, 'billingRecovery.startedAt': recovery.startedAt, 'billingRecovery.purgingAt': { $exists: false },
                        billingReview: user.billingReview ?? { $exists: false }, 'billingAccount.costReview': user.billingAccount?.costReview ?? { $exists: false } }, { $unset: { billingRecovery: '' } });
                    if (restored.modifiedCount) result.restored++;
                    continue;
                }
            }
            const fresh = await users.findOne({ _id: user._id });
            if (!fresh?.billingRecovery || fresh.billingRecovery.startedAt.getTime() !== recovery.startedAt.getTime()) continue;
            if (hasBlockingBillingReview(fresh.billingReview) || hasBlockingFinancialReview(fresh.billingAccount)) throw new Error('Resolve billing and cost review before claiming archive deletion.');
            if (legacy?.isInternal(fresh)) continue;
            if (!isDeepStrictEqual(recoveryEntitlementFence(before), recoveryEntitlementFence(fresh))) continue;
            if (trialStart && !expiredTrialStart(fresh)) continue;
            // Snapshot the ledger before destructive work. A concurrently funded
            // account fails this claim and is reconsidered on the next sweep.
            const claimed = fresh.billingProviderSelection
                ? await claimProviderTrialArchive(db, fresh)
                : Boolean((await users.updateOne({ ...recoveryEntitlementFence(fresh),
                    $or: [{ stripeBillingLease: { $exists: false } }, { 'stripeBillingLease.until': { $lte: new Date() } }],
                    billingAccount: fresh.billingAccount ?? { $exists: false }, billingRecovery: fresh.billingRecovery },
                { $set: { 'billingRecovery.purgingAt': new Date() } })).modifiedCount);
            if (!claimed) continue;
            const deletion = await deleteRecoveryArchive(db, user, removeObject);
            if (deletion === 'purged') result.purged++;
            if (deletion === 'failed') result.failed++;
        } catch { result.failed++; }
    }
    return result;
}

/** A checkout claimed for a trial is not paid service. Keep unresolved purchases and the purge fence under the same lease. */
async function claimProviderTrialArchive(db: Db, expected: User) {
    try {
        return await withBillingLease(db, expected.authSubject, async (latest, owner) => {
            if (!expiredTrialStart(latest) || latest.localBilling || latest.stripeCustomerId || latest.stripeSubscriptionId
                || Object.keys(latest.uploadReservations || {}).length || !isDeepStrictEqual(recoveryEntitlementFence(expected), recoveryEntitlementFence(latest))
                || !isDeepStrictEqual(expected.billingRecovery, latest.billingRecovery) || !isDeepStrictEqual(expected.billingAccount, latest.billingAccount)) return false;
            const purchase = await findActiveProviderPurchase(latest.authSubject, 'base', db);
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
    for (const day of recoveryWarningDays(recovery.startedAt, new Date())) {
        const id = new ObjectId(createHash('sha256').update(`${user.authSubject}:${recovery.startedAt.toISOString()}:${day}`).digest('hex').slice(0, 24));
        await db.collection(Collections.NOTIFICATIONS).updateOne({ _id: id }, { $setOnInsert: { userId: user._id, type: 'warning', title: 'Your archive needs billing recovery',
            message: `Restore billing or export your recordings before ${recovery.purgeAt.toISOString().slice(0, 10)}. Unfunded recordings and export archives are removed after 30 days.`, link: '/settings?tab=billing', isRead: false, createdAt: new Date() } }, { upsert: true });
        await users.updateOne({ _id: user._id, 'billingRecovery.startedAt': recovery.startedAt }, { $addToSet: { 'billingRecovery.warnings': day } });
    }
}

export async function deleteRecoveryArchive(db: Db, expected: User, removeObject: typeof deleteFromR2): Promise<'purged' | 'deferred' | 'failed'> {
    if (!expected.billingRecovery) return 'deferred';
    try {
        return await withBillingLease(db, expected.authSubject, async (user, owner) => {
            const recovery = user.billingRecovery;
            if (!recovery?.purgingAt || recovery.purgedAt || +recovery.startedAt !== +expected.billingRecovery!.startedAt
                || recovery.localContractId !== expected.billingRecovery?.localContractId
                || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending
                || hasBlockingBillingReview(user.billingReview) || hasBlockingFinancialReview(user.billingAccount)) return 'deferred';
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
    const ids = recordings.map(recording => recording._id);
    if (user.localBilling || recordings.some(recording => recording.transcriptionReceipt?.localUsage)) {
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

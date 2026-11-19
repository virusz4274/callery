import type { Db } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { checkStorageAccess, checkUserAccess } from '@/lib/access-control';
import { billingEnabled } from '@/lib/config';
import { canUseMeteredOverage } from '@/lib/access-control-common';
import { logger } from '@/lib/logger';
import { ApiError } from './contracts';
import { completeLocalUploadUsage, completeTrialUploadAfterLocalActivation, hasAcceptedTrialUpload, reserveLocalUploadUsage, releaseLocalUploadUsage } from '@/lib/billing-runtime/local-usage-ledger';
import { ledgerKey } from '@/lib/billing-runtime/account-ledger';
import { PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { recordInternalStorageExpense } from './internal-storage-expenses';

type AccountingUser = User & { uploadReservations?: Record<string, number>; uploadReceipts?: Record<string, Date> };
export async function reserveUpload(owner: string, id: string, bytes: number, database?: Db) {
    const db = database || await getMongoDb();
    const users = db.collection<AccountingUser>(Collections.USERS);
    const user = await users.findOne({ authSubject: owner });
    if (!user || !checkUserAccess(user).allowed) throw new ApiError(403, 'account_unavailable', 'Upload access is unavailable.');
    if (billingEnabled() && user.localBilling) {
        if (hasAcceptedTrialUpload(user, id, bytes)) return;
        if (!user.billingAccount?.localUsage?.uploads[id]) {
            const reserved = Object.values(user.uploadReservations || {}).reduce((sum, size) => sum + size, 0);
            const access = checkStorageAccess({ ...user, storageUsed: user.storageUsed + reserved }, bytes);
            if (!access.allowed) throw new ApiError(403, 'storage_quota_exceeded', access.reason || 'Storage quota exceeded.');
        }
        try { await reserveLocalUploadUsage(owner, id, bytes, new Date(), db); }
        catch (error) {
            if (error instanceof PrepaidFundingRequiredError) throw new ApiError(402, 'prepaid_credit_required', error.message);
            throw new ApiError(503, 'billing_sync_pending', 'Usage billing is being synchronized. Retry shortly.');
        }
        return;
    }
    const reserved = Object.values(user.uploadReservations || {}).reduce((sum, size) => sum + size, 0);
    const access = checkStorageAccess({ ...user, storageUsed: user.storageUsed + reserved }, bytes);
    if (!access.allowed) throw new ApiError(403, 'storage_quota_exceeded', access.reason || 'Storage quota exceeded.');
    const quota = billingEnabled() && !canUseMeteredOverage(user);
    const result = await users.updateOne({
        authSubject: owner, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true }, teamInvitationPending: { $ne: true },
        ...(billingEnabled() ? {
            localBilling: { $exists: false },
            stripeSubscriptionStatus: user.stripeSubscriptionStatus ?? { $exists: false },
            billingEntitlement: user.billingEntitlement ?? { $exists: false },
            stripeMetering: user.stripeMetering ?? { $exists: false },
            stripeSubscriptionId: user.stripeSubscriptionId ?? { $exists: false },
            stripeCurrentPeriodEnd: user.stripeCurrentPeriodEnd ?? { $exists: false },
            trialEndsAt: user.trialEndsAt ?? { $exists: false },
            lifetimePurchase: user.lifetimePurchase ?? { $exists: false },
            lifetimeUsageSetup: user.lifetimeUsageSetup ?? { $exists: false },
            billingReview: user.billingReview ?? { $exists: false },
            stripePaymentIssues: user.stripePaymentIssues ?? { $exists: false },
            'billingSettings.allowOverage': user.billingSettings.allowOverage,
        } : {}),
        [`uploadReservations.${id}`]: { $exists: false }, [`uploadReceipts.${id}`]: { $exists: false },
        $expr: { $and: [
            { $lt: [{ $size: { $objectToArray: { $ifNull: ['$uploadReservations', {}] } } }, 10] },
            { $lte: [{ $add: [{ $sum: { $map: { input: { $objectToArray: { $ifNull: ['$uploadReservations', {}] } }, as: 'reservation', in: '$$reservation.v' } } }, bytes] }, 5 * 1024 ** 3] },
            ...(quota ? [{ $lte: [{ $add: [{ $ifNull: ['$storageUsed', 0] }, { $sum: { $map: { input: { $objectToArray: { $ifNull: ['$uploadReservations', {}] } }, as: 'reservation', in: '$$reservation.v' } } }, bytes] }, '$storageAllocation'] }] : []),
        ] },
    }, { $set: { [`uploadReservations.${id}`]: bytes } });
    if (result.modifiedCount) {
        if (billingEnabled() && ['subscription', 'lifetime'].includes(user.billingEntitlement?.source || '')) {
            try {
                const current = await users.findOne({ authSubject: owner });
                if (!current) throw new Error('Account unavailable.');
                const { reserveStorageUsage } = await import('@/lib/stripe/ledger');
                await reserveStorageUsage(owner, { id, projectedStoredBytes: current.storageUsed + Object.values(current.uploadReservations || {}).reduce((sum, size) => sum + size, 0) }, db);
            } catch (error) {
                await users.updateOne({ authSubject: owner }, { $unset: { [`uploadReservations.${id}`]: '' } });
                if (error instanceof PrepaidFundingRequiredError) throw new ApiError(402, 'prepaid_credit_required', error.message);
                throw new ApiError(503, 'billing_sync_pending', 'Usage billing is being synchronized. Retry shortly.');
            }
        }
        return;
    }
    const current = await users.findOne({ authSubject: owner });
    if (current?.uploadReservations?.[id] === bytes || current?.uploadReceipts?.[id]) return;
    throw new ApiError(409, 'upload_capacity_exceeded', 'Storage quota or the ten active upload limit was reached. Retry after completing or cancelling an upload.');
}
export async function releaseUpload(owner: string, id: string, database?: Db) {
    const db = database || await getMongoDb();
    const users = db.collection<AccountingUser>(Collections.USERS);
    const user = billingEnabled() ? await users.findOne({ authSubject: owner }) : undefined;
    if (user?.billingAccount?.localUsage?.uploads[id] && await releaseLocalUploadUsage(owner, id, db)) return;
    await users.updateOne({ authSubject: owner }, { $unset: { [`uploadReservations.${id}`]: '' } });
    if (user?.billingAccount?.reservations[ledgerKey(`storage-upload:${id}`)]) {
        const { releaseStorageUsage } = await import('@/lib/stripe/ledger');
        await releaseStorageUsage(owner, id, db);
    }
}
// Receipt and all user counters change in ONE atomic document update. A crash
// before the session checkpoint cannot charge the same upload twice.
export async function accountUpload(owner: string, id: string, bytes: number, duration: number, database?: Db) {
    const db = database || await getMongoDb();
    const managed = billingEnabled();
    const users = db.collection<AccountingUser>(Collections.USERS);
    function completeAcceptedBillingUpload(user: AccountingUser) {
        if (user.billingAccount?.localUsage?.uploads[id] || !user.localBilling) return completeLocalUploadUsage(owner, id, bytes, duration, new Date(), db);
        return completeTrialUploadAfterLocalActivation(owner, id, bytes, duration, new Date(), db);
    }
    if (managed) {
        const user = await users.findOne({ authSubject: owner });
        if (user?.localBilling || user?.billingAccount?.localUsage?.uploads[id]) return completeAcceptedBillingUpload(user);
    }
    const result = await users.findOneAndUpdate({ authSubject: owner, [`uploadReceipts.${id}`]: { $exists: false },
        ...(managed ? { localBilling: { $exists: false } } : {}),
    }, [
        { $set: { storageUsed: { $add: [{ $ifNull: ['$storageUsed', 0] }, bytes] }, totalRecordings: { $add: [{ $ifNull: ['$totalRecordings', 0] }, 1] }, totalDuration: { $add: [{ $ifNull: ['$totalDuration', 0] }, duration] }, [`uploadReceipts.${id}`]: new Date(), updatedAt: new Date() } },
        { $set: { storagePeakUsed: { $max: [{ $cond: [{ $eq: [{ $ifNull: ['$storagePeakPeriodEnd', null] }, { $ifNull: ['$stripeCurrentPeriodEnd', null] }] }, { $ifNull: ['$storagePeakUsed', 0] }, 0] }, '$storageUsed'] }, storagePeakPeriodEnd: { $ifNull: ['$stripeCurrentPeriodEnd', null] } } },
        { $unset: `uploadReservations.${id}` },
    ], { returnDocument: 'after' });
    const current = result || await users.findOne({ authSubject: owner });
    if (!result && managed && current?.localBilling) return completeAcceptedBillingUpload(current);
    if (managed && current) {
        try { await recordInternalStorageExpense(current, db); }
        catch { logger.warn('Could not record optional Internal storage observations.'); }
    }
    return current;
}

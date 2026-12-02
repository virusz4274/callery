import { isDeepStrictEqual } from 'node:util';
import type { Db, Filter } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { deleteFromR2 } from '@/lib/r2';
import { billingEnabled } from '@/lib/config';
import { PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { lifetimeUsageCovers, localServiceCovers } from '@/lib/billing/local-account';
import { findActiveProviderPurchase, findActiveReplacementPurchase } from '@/lib/billing/purchases';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import { fundRetainedLocalStorageForRecovery } from './local-usage-ledger';
import { verifyClosedSubscription } from './subscription-closure-proof';
import { recoveryDeadline, recoveryEntitlementFence, notifyArchiveRecovery, deleteRecoveryArchive } from './archive-recovery';
import { adapterForWorkerScope, type BillingWorkerAdapters } from './worker-connection';

function localRecoveryFence(user: User): Filter<User> {
    return { ...recoveryEntitlementFence(user), billingRecovery: user.billingRecovery ?? { $exists: false },
        storageUsed: user.storageUsed, billingSettings: user.billingSettings,
        uploadReservations: user.uploadReservations ?? { $exists: false }, teamInvitationPending: { $ne: true },
        'localAutomaticTopup.charge': user.localAutomaticTopup?.charge ?? { $exists: false } };
}

/** Apply existing recovery terms using local coverage and actual retained storage. */
export async function processLocalBillingRecovery(db: Db, adapters?: BillingWorkerAdapters, limit = 15, removeObject = deleteFromR2) {
    const users = db.collection<User>(Collections.USERS);
    const result = { started: 0, restored: 0, purged: 0, deferred: 0, failed: 0 };
    if (!billingEnabled()) return result;
    const eligible: Filter<User> = { 'localBilling.state': { $in: ['active', 'ended'] }, disabled: { $ne: true },
        'softDelete.isDeleted': { $ne: true }, teamInvitationPending: { $ne: true },
        $or: [{ storageUsed: { $gt: 0 } }, { 'billingRecovery.localReason': { $exists: true } }] };
    for (const observed of await users.find(eligible).sort({ billingRecoveryCheckedAt: 1 }).limit(limit).toArray()) {
        let user = observed;
        const contract = user.localBilling!;
        if (user.billingRecovery && user.billingRecovery.localContractId !== contract.contractId) continue;
        try {
            await users.updateOne({ _id: user._id }, { $set: { billingRecoveryCheckedAt: new Date() } });
            if (hasBlockingBillingReview(user.billingReview) || user.billingAccount?.walletRefund
                || Object.keys(user.uploadReservations || {}).length || Object.keys(user.billingAccount?.localUsage?.uploads || {}).length) { result.deferred++; continue; }
            const now = new Date();
            if (!user.billingRecovery?.purgingAt && !lifetimeUsageCovers(contract, now, user.billingAccount?.postpaidUsage)) { result.deferred++; continue; }
            let reason: NonNullable<User['billingRecovery']>['localReason'];
            if (user.billingRecovery?.purgingAt) reason = user.billingRecovery.localReason;
            else if (localServiceCovers(contract, now)) {
                try {
                    if (!await fundRetainedLocalStorageForRecovery(user.authSubject, now, db)) { result.deferred++; continue; }
                } catch (error) {
                    if (!(error instanceof PrepaidFundingRequiredError)) throw error;
                    reason = 'storage';
                }
                if (!reason) {
                    if (user.billingRecovery) {
                        const restored = await users.updateOne(localRecoveryFence(user), { $unset: { billingRecovery: '' } });
                        if (restored.matchedCount) result.restored++;
                    }
                    continue;
                }
            } else if (contract.source === 'subscription' && !contract.lifetimeConversion && contract.subscription) {
                const adapter = adapterForWorkerScope(contract.subscription, adapters);
                if (adapter && await verifyClosedSubscription(adapter, contract, now)) reason = 'contract_ended';
            }
            if (!reason) { result.deferred++; continue; }
            if (!user.billingRecovery) {
                const started = await users.findOneAndUpdate({ ...localRecoveryFence(user), billingAccount: user.billingAccount ?? { $exists: false } }, {
                    $set: { billingRecovery: { startedAt: now, purgeAt: recoveryDeadline(now), warnings: [], localReason: reason, localContractId: contract.contractId } },
                }, { returnDocument: 'after' });
                if (!started) continue;
                user = started;
                result.started++;
            }
            const recovery = user.billingRecovery!;
            if (recovery.purgedAt) continue;
            await notifyArchiveRecovery(db, user, recovery);
            if (recovery.purgeAt > now) continue;
            if (!recovery.purgingAt) {
                const claimed = await withBillingLease(db, user.authSubject, async (fresh, owner) => {
                    const latest = fresh.billingRecovery;
                    if (!latest || latest.purgingAt || latest.purgedAt || latest.startedAt.getTime() !== recovery.startedAt.getTime()
                        || !isDeepStrictEqual(localRecoveryFence(user), { ...localRecoveryFence(fresh), billingRecovery: recovery })
                        || !isDeepStrictEqual(user.billingAccount, fresh.billingAccount)) return false;
                    const openWallet = await findActiveProviderPurchase(user.authSubject, 'wallet', db);
                    const replacement = await findActiveReplacementPurchase(user.authSubject, contract.contractId, db);
                    if (fresh.localAutomaticTopup?.charge || openWallet || replacement) return false;
                    return Boolean((await users.updateOne({
                        ...billingFence(fresh, owner), ...localRecoveryFence(fresh), billingAccount: fresh.billingAccount ?? { $exists: false },
                    }, { $set: { 'billingRecovery.purgingAt': new Date() } })).matchedCount);
                });
                if (!claimed) { result.deferred++; continue; }
            }
            const deletion = await deleteRecoveryArchive(db, user, removeObject);
            result[deletion]++;
        } catch (error) {
            if (error instanceof BillingBusyError) result.deferred++;
            else result.failed++;
        }
    }
    return result;
}

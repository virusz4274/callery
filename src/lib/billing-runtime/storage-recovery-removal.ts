import 'server-only';
import { ObjectId, type Db } from 'mongodb';
import { sameExternalReference } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod } from '@/lib/billing/local-usage';
import { matchesPostpaidAuthorization } from '@/lib/billing/postpaid-usage';
import type { PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import type { ExportJob, User } from '@/lib/db/types';
import { withExportRequestLease } from '@/lib/export-processor/policy';
import { claimUncoveredRecordings } from '@/lib/integrations/recording-deletions';
import { Collections } from '@/lib/mongodb';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import { RECOVERY_WARNING_DAYS, recoveryDeadline } from './archive-recovery';
import { hasPendingArchiveWork } from './ended-subscription-recovery';
import { storageCoverage } from './storage-recovery';
import { protectedHash, storageRecoveryPreview } from './storage-recovery-preview';
import type { LocalBillingWorkerConnection } from './worker-connection';

function eligible(user: User, adapter: PaymentProviderAdapter, now: Date) {
    const recovery = user.storageRecovery, account = user.localBilling, usage = user.billingAccount?.postpaidUsage;
    if (!recovery || !account || !user.billingSettings?.usage || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery
        || recovery.removingAt || recovery.contractId !== account.contractId || !recovery.protectedHash
        || !(recovery.startedAt instanceof Date && recovery.finalWarningAt instanceof Date && recovery.purgeAt instanceof Date
            && recovery.startedAt >= account.activatedAt && recovery.purgeAt >= recoveryDeadline(recovery.startedAt)
            && +recovery.finalWarningAt >= +recovery.startedAt + 29 * 86400_000 && +recovery.finalWarningAt + 86400_000 <= +now
            && recovery.purgeAt <= now) || !RECOVERY_WARNING_DAYS.every(day => recovery.warnings.includes(day))
        || account.lifetimeUsageCheckout || account.reversalPausedAccess || Object.keys(account.reversalReviews ?? {}).length
        || account.scheduledStorageAddon || usage?.pending || usage?.issue || usage?.paymentConflict || usage?.reservedMicros
        || user.billingAccount?.postpaidStorageOpening || storageCoverage(user, adapter.scope, now) !== 'uncovered') return false;
    const period = currentLocalUsagePeriod(user.billingAccount, account, now);
    return !period?.storage.grossEarnedMicros && !period?.storageHeldMicros;
}

/** An active mandate or a posted payment alone cannot prove the current plan and its covered capacity. */
async function verifiedCoverage(user: User, adapter: PaymentProviderAdapter) {
    const account = user.localBilling!, usage = user.billingAccount?.postpaidUsage;
    if (usage) {
        if (!adapter.postpaid) return false;
        const remote = await adapter.postpaid.retrieveAuthorization(usage.authorization);
        if (remote.status !== 'ready' || !remote.hasPaymentMethod || remote.terminal || !matchesPostpaidAuthorization(remote, usage)) return false;
    }
    if (account.feeWaiver) {
        if (account.source !== 'lifetime' || account.feeWaiver.amountMinor !== 20000 || !adapter.catalog
            || !account.feeWaiver.approvedBy || !account.feeWaiver.reason || !account.feeWaiver.publicationId) return false;
        await adapter.catalog.verifyOffer({ offer: account.offer, price: { currency: 'USD', amountMinor: 20000 }, purpose: 'lifetime' });
        return true;
    }
    const subscription = account.source === 'subscription';
    const ref = subscription ? account.paidThrough?.payment : account.initialPayment;
    if (!ref || !account.customer || !account.initialPayment || (subscription && (!usage || usage.baseMinor !== account.terms.price.amountMinor))) return false;
    const payment = await adapter.retrievePayment(ref);
    return payment.status === 'succeeded' && payment.reversals === 'none' && payment.total.currency === 'USD'
        && payment.kind === (subscription ? 'on_demand' : 'one_time')
        && sameExternalReference(payment.payment, ref) && sameExternalReference(payment.customer, account.customer)
        && (subscription ? sameExternalReference(payment.authorization, usage?.authorization)
            : payment.products.length === 1 && payment.products[0].quantity === 1 && sameExternalReference(payment.products[0].offer, account.offer));
}

async function claimBatch(db: Db, expected: User, adapter: PaymentProviderAdapter, clock: () => Date) {
    return withBillingLease(db, expected.authSubject, async (user, owner) => {
        if (!user._id.equals(expected._id) || !eligible(user, adapter, clock()) || await hasPendingArchiveWork(db, user)) return 0;
        return withExportRequestLease(user.authSubject, async (_, assertOwned) => {
            const authSubject = user.authSubject;
            if (await db.collection<ExportJob>(Collections.EXPORT_JOBS).findOne({ authSubject, $or: [
                { status: { $in: ['pending', 'processing'] } }, { archiveExpiresAt: { $gt: clock() }, cleanedAt: { $exists: false } },
            ] }, { projection: { _id: 1 } })) return 0;
            const preview = await storageRecoveryPreview(db, user);
            if (!preview || protectedHash(preview) !== user.storageRecovery!.protectedHash
                || preview.files.some(file => Date.parse(file.createdAt) > +user.storageRecovery!.finalWarningAt!)) return 0;
            const batch = preview.files.filter(file => !file.keep).slice(-20).reverse()
                .map(file => ({ _id: new ObjectId(file.id), fileSize: file.bytes }));
            if (!batch.length || !await verifiedCoverage(user, adapter) || await hasPendingArchiveWork(db, user)) return 0;
            await assertOwned();
            const now = clock();
            if (!eligible(user, adapter, now)) return 0;
            // Fence both the selection and all ways to restore service. The marker also stops new
            // usage until the durable recording worker has finished adjusting the stored byte count.
            const users = db.collection<User>(Collections.USERS);
            const saved = await users.updateOne({
                ...billingFence(user, owner), authSubject, storageRecovery: user.storageRecovery, localBilling: user.localBilling,
                planKey: user.planKey, billingSettings: user.billingSettings, storageUsed: user.storageUsed,
                billingReview: user.billingReview ?? { $exists: false }, billingRecovery: { $exists: false },
                'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
                teamInvitationPending: { $ne: true }, uploadReservations: user.uploadReservations ?? { $exists: false },
            }, { $set: { 'storageRecovery.removingAt': now } });
            if (!saved.matchedCount) return 0;
            const count = await claimUncoveredRecordings(db, authSubject, batch, now);
            if (!count) await users.updateOne({ ...billingFence(user, owner), 'storageRecovery.removingAt': now },
                { $unset: { 'storageRecovery.removingAt': '' } });
            return count;
        }, db);
    });
}

export async function processUncoveredRemovals(db: Db, connection: LocalBillingWorkerConnection, clock = () => new Date()) {
    const result = { claimed: 0, failed: 0 };
    if (connection.collectionStatus !== 'ready') return result;
    const { adapter } = connection;
    const users = db.collection<User>(Collections.USERS);
    const due = await users.find({
        'localBilling.offer.provider': adapter.scope.provider, 'localBilling.offer.environment': adapter.scope.environment,
        'localBilling.offer.merchantAccount': adapter.scope.merchantAccount, 'localBilling.state': 'active',
        'storageRecovery.purgeAt': { $lte: clock() }, 'storageRecovery.protectedHash': { $exists: true },
        'storageRecovery.removingAt': { $exists: false }, billingRecovery: { $exists: false },
    }).sort({ 'storageRecovery.lastAttemptAt': 1, _id: 1 }).limit(3).toArray();
    for (const user of due) {
        try {
            if (!(await users.updateOne({ _id: user._id, storageRecovery: user.storageRecovery },
                { $set: { 'storageRecovery.lastAttemptAt': clock() } })).matchedCount) continue;
            result.claimed += await claimBatch(db, user, adapter, clock);
        } catch (error) { if (!(error instanceof BillingBusyError)) result.failed++; }
    }
    return result;
}

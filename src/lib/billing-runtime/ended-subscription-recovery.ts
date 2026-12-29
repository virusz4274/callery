import { ObjectId, type Db } from 'mongodb';
import type { ExportJob, User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { IntegrationCollections } from '@/lib/integrations/database';
import { hasUnresolvedProviderPurchase } from '@/lib/billing/purchases';
import { closedSubscription, verifyReplacementSource } from './replacement-subscription';
import { billingWorkerScopeKey, type LocalBillingWorkerConnection } from './worker-connection';

/** A missed renewal, expired card or payment outage is never proof of cancellation. */
export function cancelledSubscription(user: User, now: Date) {
    const closed = closedSubscription(user, now);
    if (!closed) return;
    const { account, coverage, usage } = closed;
    if (account.cancelAtPeriodEnd !== true || account.reversalPausedAccess || usage.pausedService
        || account.version !== 1 || account.terms.interval !== 'month' || !account.initialPayment || account.feeWaiver
        || user.billingEntitlement?.reference !== account.contractId || user.planKey !== account.terms.planKey
        || usage.purchaseOperationId !== account.contractId || usage.reservedMicros !== 0 || usage.outstandingMicros !== 0
        || !(usage.baseMinor > 0 && usage.baseMinor === account.terms.price.amountMinor)
        || ![coverage.start, coverage.end, usage.closedAt].every(date => date instanceof Date && Number.isFinite(+date))
        || coverage.end <= coverage.start || user.billingRecovery?.purgedAt
        || (user.billingRecovery && user.billingRecovery.endedContractId !== account.contractId)) return;
    return closed;
}

/** Require a fresh terminal provider read both before offering a recovery window and before claiming deletion. */
export async function verifyCancellation(user: User, now: Date, connections: readonly LocalBillingWorkerConnection[]) {
    const closed = cancelledSubscription(user, now);
    if (!closed) return false;
    const scope = billingWorkerScopeKey(closed.account.customer);
    const matching = connections.filter(connection => billingWorkerScopeKey(connection.adapter.scope) === scope);
    return matching.length === 1 && matching[0].collectionStatus === 'ready' && await verifyReplacementSource(matching[0].adapter, closed);
}

/** Run under the billing lease. A replacement and all other unresolved purchases block deletion. */
export async function hasPendingArchiveWork(db: Db, user: User) {
    const ledger = user.billingAccount;
    if (Object.keys(user.uploadReservations ?? {}).length || Object.keys(ledger?.localUsage?.uploads ?? {}).length
        || Object.values(ledger?.localUsage?.audio ?? {}).some(row => row.state === 'reserved')
        || Object.values(ledger?.includedAudio ?? {}).some(row => !row.releasedAt)) return true;
    const owner = user.authSubject;
    const fields = { projection: { _id: 1 } };
    return await hasUnresolvedProviderPurchase(db, owner)
        || Boolean(await db.collection(IntegrationCollections.jobs).findOne({ owner, state: { $in: ['pending', 'running', 'submitted', 'needs_review'] } }, fields))
        || Boolean(await db.collection(IntegrationCollections.uploads).findOne({ owner, state: { $in: ['initializing', 'uploading', 'finalizing'] } }, fields))
        || Boolean(await db.collection(Collections.RECORDINGS).findOne({ authSubject: owner, 'transcriptionReceipt.readyAt': { $exists: true },
            'transcriptionReceipt.queuedAt': { $exists: false } }, fields))
        || Boolean(await db.collection('billing_local_erased_audio').findOne({ subject: owner, settledAt: { $exists: false } }, fields));
}

/** Never remove a paid archive while a customer export is in flight or still downloadable. */
export async function canFinishPaidRecovery(db: Db, user: User, now: Date) {
    const recovery = user.billingRecovery;
    if (!recovery?.finalWarningAt || !(+recovery.finalWarningAt + 86400_000 <= +now)) return false;
    const jobs = db.collection<ExportJob>(Collections.EXPORT_JOBS);
    const authSubject = user.authSubject;
    if (await jobs.findOne({ authSubject, $or: [
        { status: { $in: ['pending', 'processing'] } },
        { archiveExpiresAt: { $gt: now }, cleanedAt: { $exists: false } },
    ] })) return false;
    if (recovery.purgingAt || !await db.collection(Collections.RECORDINGS).findOne({ authSubject }, { projection: { _id: 1 } })) return true;
    // Expired archives are marked failed on cleanup, but retain their completion timestamp.
    if (!recovery.exportJobId || !ObjectId.isValid(recovery.exportJobId)) return false;
    const job = await jobs.findOne({ _id: new ObjectId(recovery.exportJobId), authSubject });
    return Boolean(job?.completedAt && job.completedAt <= now && job.cacheEligible === true
        && !job.parts.some(part => part.missingAudio) && (job.status === 'completed' || job.cleanedAt));
}

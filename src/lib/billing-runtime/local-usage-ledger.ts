import { checkStorageConsent, committedStorageBytes } from '@/lib/billing/storage-preview';
import { usageEnabled, type UsagePreferences } from '@/lib/billing/usage-preferences';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { lifetimeUsageCovers, localServiceCovers } from '@/lib/billing/local-account';
import { ensureLocalPeriod, localUsageWindow, reduceLocalStorageHold, syncLocalStorage } from '@/lib/billing/local-usage';
import { BillingSyncPendingError } from '@/lib/billing/local-usage-errors';
import { assertBillingQuantity } from '@/lib/billing/amounts';
import { PostpaidUsageBlockedError, postpaidUsageCovers } from '@/lib/billing/postpaid-usage';
import type { ProviderScope } from '@/lib/billing/providers/contract';
import { mutateBillingAccount, type BillingAccount } from './account-ledger';
import { BillingBusyError } from './account-lock';

export function assertLocalBillingAdmission(user: User, at: Date, account = user.billingAccount) {
    const contract = user.localBilling;
    const usage = account?.postpaidUsage;
    if (user.storageRecovery?.removingAt || !contract || !localServiceCovers(contract, at) || !lifetimeUsageCovers(contract, at, usage)
        || (usage && usage.usagePlan !== contract.terms.planKey)) {
        throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
    }
    if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery?.purgingAt
        || user.billingRecovery || hasBlockingBillingReview(user.billingReview)) throw new Error('New usage is paused while billing is reviewed.');
    return contract;
}

/** Assess retained storage when opening a new usage window. */
export function openLocalBillingPeriod(account: BillingAccount, user: User, at: Date) {
    const contract = assertLocalBillingAdmission(user, at, account);
    const period = ensureLocalPeriod(account, contract, at);
    const opening = account.postpaidStorageOpening;
    const stock = Math.max(user.storageUsed || 0, opening && +opening.start === +period.start ? opening.bytes : 0);
    const accepted = Object.values(account.localUsage!.uploads).some(upload => upload.acceptedPeriodId === period.id);
    const storageEnabled = usageEnabled(user, 'storage');
    syncLocalStorage(account, period, storageEnabled || accepted ? stock : Math.min(stock, period.allowance.storageBytes),
        storageEnabled, false, at, user.billingSettings.usage.monthlyLimitMinor);
    if (opening && opening.start <= period.start) delete account.postpaidStorageOpening;
    user.transcriptionUsed = period.consumedSeconds;
    user.storagePeakUsed = period.storagePeakBytes;
    user.storagePeakPeriodEnd = period.end;
    return period;
}

export async function enableLocalOverage(db: Db, subject: string, contractId: string, leaseOwner: string, at: Date, usage: UsagePreferences, storageQuoteId?: unknown) {
    await mutateBillingAccount(subject, (account, user) => {
        if (user.localBilling?.contractId !== contractId || account.postpaidUsage?.contractId !== contractId) {
            throw new BillingBusyError();
        }
        if (!postpaidUsageCovers(account.postpaidUsage, at)) {
            throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
        }
        checkStorageConsent(user, usage, storageQuoteId, at);
        user.billingSettings = { usage };
        openLocalBillingPeriod(account, user, at);
    }, db, leaseOwner);
}

/** Save the opening stock before the first deletion can make it invisible to the worker. */
export function capturePostpaidStorageOpening(account: BillingAccount, user: User, at: Date) {
    const contract = user.localBilling;
    if (!contract?.terms.postpaid || !usageEnabled(user, 'storage') || user.billingRecovery?.purgingAt || user.storageRecovery?.removingAt) return;
    const window = localUsageWindow(contract, at);
    if (!window || (account.localUsage?.periods[window.id]?.storagePeakBytes ?? 0) >= user.storageUsed) return;
    const billing = account.postpaidUsage;
    if (!billing || billing.closedAt || (contract.cancelAtPeriodEnd && billing.cycle.end <= at)) return;
    const start = billing.cycle.end <= window.start ? billing.cycle.end : window.start;
    if (!account.postpaidStorageOpening || account.postpaidStorageOpening.start < start) {
        account.postpaidStorageOpening = { start, bytes: user.storageUsed ?? 0 };
    }
}

function attachLocalUploadIntent(account: BillingAccount, user: User, id: string, bytes: number, at: Date) {
    const contract = assertLocalBillingAdmission(user, at, account);
    const period = ensureLocalPeriod(account, contract, at);
    const local = account.localUsage!;
    const previous = local.uploads[id];
    if (user.uploadReceipts?.[id]) return;
    if (previous && previous.bytes !== bytes) throw new Error('The upload reservation has a different verified size.');
    const reservations = user.uploadReservations ??= {};
    if (!previous && reservations[id] !== undefined) throw new Error('An accepted upload belongs to its original entitlement.');
    if (!previous && Object.keys(reservations).length >= 10) throw new Error('The ten active upload limit was reached.');
    if (!previous && Object.values(reservations).reduce((sum, size) => sum + size, bytes) > 5 * 1024 ** 3) throw new Error('The staging byte limit was reached.');
    const scheduled = contract.scheduledStorageAddon;
    if (!previous && scheduled) {
        const nextCapacity = contract.allowance.storageBytes + (scheduled.tier?.storageBytes ?? 0);
        const projected = committedStorageBytes(user) + bytes;
        if (nextCapacity < period.allowance.storageBytes && projected > nextCapacity) {
            throw new PostpaidUsageBlockedError('This upload would exceed your scheduled storage capacity. Keep your current pack or free up space first.');
        }
    }
    local.uploads[id] = { bytes, acceptedPeriodId: previous?.acceptedPeriodId || period.id };
    reservations[id] = bytes;
    return period;
}

/** Commit the physical staging reservation and its billing hold together. */
export async function reserveLocalUploadUsage(subject: string, id: string, bytes: number, at: Date, db?: Db) {
    return mutateBillingAccount(subject, (account, user) => {
        if (user.uploadReceipts?.[id] || account.localUsage?.uploads[id]?.bytes === bytes) return;
        const period = openLocalBillingPeriod(account, user, at);
        if (Object.keys(user.uploadReservations ?? {}).some(key => !account.localUsage!.uploads[key])) {
            throw new BillingSyncPendingError('Finish or cancel your trial uploads before starting a paid upload.');
        }
        if (Object.values(account.localUsage!.uploads).some(upload => upload.acceptedPeriodId !== period.id)) {
            throw new BillingSyncPendingError('Finish the uploads accepted in the previous billing window before starting another upload.');
        }
        if (attachLocalUploadIntent(account, user, id, bytes, at)) {
            syncLocalStorage(account, period, user.storageUsed, usageEnabled(user, 'storage'), false, at, user.billingSettings.usage.monthlyLimitMinor);
        }
    }, db);
}

export async function releaseLocalUploadUsage(subject: string, id: string, db?: Db) {
    return mutateBillingAccount(subject, (account, user) => {
        const local = account.localUsage;
        const reservation = local?.uploads[id];
        if (!local || !reservation) return false;
        delete local.uploads[id];
        delete user.uploadReservations?.[id];
        const accepted = local.periods[reservation.acceptedPeriodId];
        if (!accepted) throw new Error('The accepted storage usage period is unavailable.');
        reduceLocalStorageHold(account, accepted, user.storageUsed);
        return true;
    }, db);
}

/** An upload accepted before paid activation retains its original trial quota. */
export function hasAcceptedTrialUpload(user: User, id: string, bytes: number) {
    return Boolean(user.localBilling
        && !user.billingRecovery?.purgingAt && user.uploadReservations?.[id] === bytes
        && !user.billingAccount?.localUsage?.uploads[id]);
}

/** Finish the frozen trial reservation. Current retained storage is assessed separately in the local window. */
export async function completeTrialUploadAfterLocalActivation(subject: string, id: string, bytes: number, duration: number, at: Date, db: Db) {
    return mutateBillingAccount(subject, (_account, user) => {
        if (user.uploadReceipts?.[id]) return user;
        if (!hasAcceptedTrialUpload(user, id, bytes)) throw new Error('The accepted trial upload reservation is unavailable.');
        user.storageUsed = assertBillingQuantity(user.storageUsed + bytes);
        delete user.uploadReservations![id];
        user.totalRecordings += 1;
        user.totalDuration += duration;
        (user.uploadReceipts ??= {})[id] = at;
        return user;
    }, db);
}

/** The retained object, receipts, counters, and usage charge commit together. */
export async function completeLocalUploadUsage(subject: string, id: string, bytes: number, duration: number, at: Date, db?: Db) {
    return mutateBillingAccount(subject, (account, user) => {
        if (user.uploadReceipts?.[id]) return user;
        const local = account.localUsage;
        const reservation = local?.uploads[id];
        const period = reservation && local?.periods[reservation.acceptedPeriodId];
        if (!local || !reservation || !period || reservation.bytes !== bytes || user.uploadReservations?.[id] !== bytes) {
            throw new Error('The local upload reservation is unavailable.');
        }
        // Promotion was authorized against the retained-storage hold. Recover
        // an already-persisted recording without re-opening service or buying
        // additional usage if coverage expired before accounting completed.
        user.storageUsed = assertBillingQuantity(user.storageUsed + bytes);
        delete local.uploads[id];
        delete user.uploadReservations[id];
        syncLocalStorage(account, period, user.storageUsed, false, true, at);
        if (!user.storagePeakPeriodEnd || period.end >= user.storagePeakPeriodEnd) {
            user.storagePeakUsed = period.storagePeakBytes;
            user.storagePeakPeriodEnd = period.end;
        }
        user.totalRecordings += 1;
        user.totalDuration += duration;
        (user.uploadReceipts ??= {})[id] = at;
        return user;
    }, db);
}

/** Assess retained storage once at the start of each usage window. */
export async function startPostpaidStorageWindows(db: Db, scope: ProviderScope, now = new Date(), limit = 20) {
    const users = db.collection<User>(Collections.USERS);
    const due = await users.find({
        'localBilling.customer.provider': scope.provider, 'localBilling.customer.environment': scope.environment,
        'localBilling.customer.merchantAccount': scope.merchantAccount,
        'localBilling.state': 'active', 'localBilling.terms.postpaid': true,
        'billingSettings.usage.storage': true,
        'billingRecovery': { $exists: false }, 'storageRecovery.removingAt': { $exists: false }, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        $and: [
            { $or: [{ storageUsed: { $gt: 0 } }, { 'billingAccount.postpaidStorageOpening.bytes': { $gt: 0 } }] },
            { $or: [
                { 'localBilling.paidThrough.start': { $lte: now }, 'localBilling.paidThrough.end': { $gt: now } },
                { 'localBilling.source': 'lifetime', 'billingAccount.postpaidUsage.cycle.start': { $lte: now },
                    'billingAccount.postpaidUsage.cycle.end': { $gt: now }, 'billingAccount.postpaidUsage.closedAt': { $exists: false } },
            ] },
            { $or: [
                { storagePeakPeriodEnd: null }, { storagePeakPeriodEnd: { $lte: now } },
                { $expr: { $gt: ['$storageUsed', { $ifNull: ['$storagePeakUsed', 0] }] } },
                { 'billingAccount.postpaidStorageOpening.start': { $lte: now } },
            ] },
            { $or: [{ postpaidStorageCheckAt: { $exists: false } }, { postpaidStorageCheckAt: { $lte: now } }] },
        ],
    }, { projection: { authSubject: 1 } }).sort({ storagePeakPeriodEnd: 1, _id: 1 }).limit(limit + 1).toArray();
    const result = { updated: 0, failed: 0, more: due.length > limit };
    for (const row of due.slice(0, limit)) {
        try {
            await mutateBillingAccount(row.authSubject, (account, user) => {
                const contract = user.localBilling;
                if (contract?.customer && contract.customer.provider === scope.provider
                    && contract.customer.environment === scope.environment && contract.customer.merchantAccount === scope.merchantAccount
                    && usageEnabled(user, 'storage')) openLocalBillingPeriod(account, user, now);
            }, db);
            result.updated++;
        } catch {
            await users.updateOne({ _id: row._id }, { $set: { postpaidStorageCheckAt: new Date(now.getTime() + 5 * 60_000) } });
            result.failed++;
        }
    }
    return result;
}

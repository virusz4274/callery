import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { lifetimeUsageCovers, localServiceCovers } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod, ensureLocalPeriod, localUsageWindow, quoteLocalStorageHold, reduceLocalStorageHold, releaseLocalStorageHold, syncLocalStorage, type LocalUsagePeriod } from '@/lib/billing/local-usage';
import { BillingSyncPendingError, PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { assertWalletAmount, walletBalance } from '@/lib/billing/retail-wallet';
import type { ProviderScope } from '@/lib/billing/providers/contract';
import { getBillingAccount, mutateBillingAccount, type BillingAccount } from './account-ledger';
import { recordMeteredUsage } from './metered-usage-events';

function recordStorageUsage(account: BillingAccount, user: User, period: LocalUsagePeriod, previousQuantity: number, at: Date) {
    if (!period.meteringCustomer || period.storage.quantity === previousQuantity) return;
    recordMeteredUsage(account, { subject: user.authSubject, customer: period.meteringCustomer, contractId: period.contractId }, {
        kind: 'storage', sourceId: `${period.id}:${period.storage.quantity}`, quantity: period.storage.quantity - previousQuantity, occurredAt: at,
        ...(user.localBilling?.contractId !== period.contractId ? { reviewReason: 'metered_contract_changed' } as const : {}),
    });
}

export function assertLocalBillingAdmission(user: User, at: Date, storageRecovery = false) {
    const contract = user.localBilling;
    if (!contract || !localServiceCovers(contract, at) || !lifetimeUsageCovers(contract, at, user.billingAccount?.postpaidUsage)) {
        throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
    }
    if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery?.purgingAt
        || user.billingRecovery && !storageRecovery || hasBlockingBillingReview(user.billingReview)) throw new Error('New usage is paused while billing is reviewed.');
    return contract;
}

/** Current retained storage is funded before work opens a new local window. */
export function openLocalBillingPeriod(account: BillingAccount, user: User, at: Date, storageRecovery = false) {
    const contract = assertLocalBillingAdmission(user, at, storageRecovery);
    const period = ensureLocalPeriod(account, contract, at);
    const previousStorage = period.storage.quantity;
    if (period.billingMode === 'postpaid') {
        const opening = account.postpaidStorageOpening;
        const stock = Math.max(user.storageUsed || 0, opening && +opening.start === +period.start ? opening.bytes : 0);
        const accepted = Object.values(account.localUsage!.uploads).some(upload => upload.acceptedPeriodId === period.id);
        syncLocalStorage(account, period, user.billingSettings.allowOverage || accepted ? stock : Math.min(stock, period.allowance.storageBytes),
            user.billingSettings.allowOverage, false, true, at);
        if (opening && opening.start <= period.start) delete account.postpaidStorageOpening;
    } else syncLocalStorage(account, period, user.storageUsed || 0, user.billingSettings.allowOverage);
    recordStorageUsage(account, user, period, previousStorage, at);
    user.transcriptionUsed = period.consumedSeconds;
    user.storagePeakUsed = period.storagePeakBytes;
    user.storagePeakPeriodEnd = period.end;
    return period;
}

/** Save the opening stock before the first deletion can make it invisible to the worker. */
export function capturePostpaidStorageOpening(account: BillingAccount, user: User, at: Date) {
    const contract = user.localBilling;
    if (!contract?.terms.postpaid || !user.billingSettings.allowOverage || user.billingRecovery?.purgingAt) return;
    const window = localUsageWindow(contract, at);
    if (!window || account.localUsage?.periods[window.id]?.billingMode === 'postpaid') return;
    const billing = account.postpaidUsage;
    if (!billing || billing.closedAt || (contract.cancelAtPeriodEnd && billing.cycle.end <= at)) return;
    const start = billing.cycle.end <= window.start ? billing.cycle.end : window.start;
    if (!account.postpaidStorageOpening || account.postpaidStorageOpening.start < start) {
        account.postpaidStorageOpening = { start, bytes: user.storageUsed ?? 0 };
    }
}

/** Assess verified retained storage while the archive is in recovery. Staged uploads cannot trigger retention. */
export async function fundRetainedLocalStorageForRecovery(subject: string, at: Date, db: Db) {
    return mutateBillingAccount(subject, (account, user) => {
        if (Object.keys(user.uploadReservations || {}).length || Object.keys(account.localUsage?.uploads || {}).length) return false;
        openLocalBillingPeriod(account, user, at, true);
        return true;
    }, db);
}

function attachLocalUploadIntent(account: BillingAccount, user: User, id: string, bytes: number, at: Date) {
    const contract = assertLocalBillingAdmission(user, at);
    const period = ensureLocalPeriod(account, contract, at);
    const local = account.localUsage!;
    const previous = local.uploads[id];
    if (user.uploadReceipts?.[id]) return;
    if (previous && previous.bytes !== bytes) throw new Error('The upload reservation has a different verified size.');
    const reservations = user.uploadReservations ??= {};
    if (!previous && reservations[id] !== undefined) throw new Error('An accepted upload belongs to its original entitlement.');
    if (!previous && Object.keys(reservations).length >= 10) throw new Error('The ten active upload limit was reached.');
    if (!previous && Object.values(reservations).reduce((sum, size) => sum + size, bytes) > 5 * 1024 ** 3) throw new Error('The staging byte limit was reached.');
    local.uploads[id] = { bytes, acceptedPeriodId: previous?.acceptedPeriodId || period.id };
    reservations[id] = bytes;
    return period;
}

/** Quote the extra paid reserve for an owned new staging request, leaving all existing holds unchanged. */
export function quoteUnacceptedLocalUpload(user: User, id: string, bytes: number, at: Date) {
    if (user.localBilling?.terms.usageMeters || user.localBilling?.terms.postpaid) return;
    const reservations = user.uploadReservations ?? {};
    const account = getBillingAccount(user);
    if (!Number.isSafeInteger(bytes) || bytes < 1 || user.uploadReceipts?.[id] || reservations[id] !== undefined || account.localUsage?.uploads[id]
        || Object.keys(reservations).length >= 10 || Object.values(reservations).reduce((sum, size) => sum + size, bytes) > 5 * 1024 ** 3) return;
    const projected = { ...user, uploadReservations: { ...reservations } };
    const balance = walletBalance(account);
    try { openLocalBillingPeriod(account, projected, at); }
    catch (error) {
        // New uploads never trigger funding of already unfunded retained storage.
        if (error instanceof PrepaidFundingRequiredError) return;
        throw error;
    }
    const afterExisting = walletBalance(account);
    const period = attachLocalUploadIntent(account, projected, id, bytes, at)!;
    const { chargedMicros, heldMicros } = quoteLocalStorageHold(account, period, projected.storageUsed || 0);
    const requiredAvailableMicros = Math.max(0, balance.availableMicros - afterExisting.availableMicros
        + chargedMicros + heldMicros - account.localUsage!.storageHeldMicros);
    return { ...balance, requiredAvailableMicros };
}

/** Physical staging reservations and their prepaid hold share one account CAS. */
export async function reserveLocalUploadUsage(subject: string, id: string, bytes: number, at: Date, db?: Db) {
    return mutateBillingAccount(subject, (account, user) => {
        if (user.localBilling?.terms.postpaid) {
            if (user.uploadReceipts?.[id] || account.localUsage?.uploads[id]?.bytes === bytes) return;
            const period = openLocalBillingPeriod(account, user, at);
            if (Object.values(account.localUsage!.uploads).some(upload => upload.acceptedPeriodId !== period.id)) {
                throw new BillingSyncPendingError('Finish the uploads accepted in the previous billing window before starting another upload.');
            }
            if (attachLocalUploadIntent(account, user, id, bytes, at)) {
                syncLocalStorage(account, period, user.storageUsed, user.billingSettings.allowOverage, false, false, at);
            }
            return;
        }
        if (attachLocalUploadIntent(account, user, id, bytes, at)) openLocalBillingPeriod(account, user, at);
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
        if (accepted?.billingMode === 'postpaid') reduceLocalStorageHold(account, accepted, user.storageUsed);
        else if (!Object.keys(local.uploads).length) releaseLocalStorageHold(account);
        else if (user.localBilling) {
            const period = currentLocalUsagePeriod(account, user.localBilling);
            // Cancellation never requires a new debit or active coverage. If
            // the window is changing, leave the shared hold for the next sync.
            if (period && local.storageHoldPeriodId === period.id && period.storagePeakBytes >= user.storageUsed) {
                reduceLocalStorageHold(account, period, user.storageUsed);
            }
        }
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
        user.storageUsed = assertWalletAmount(user.storageUsed + bytes);
        delete user.uploadReservations![id];
        user.totalRecordings += 1;
        user.totalDuration += duration;
        (user.uploadReceipts ??= {})[id] = at;
        return user;
    }, db);
}

/** The retained object, receipts, counters, and wallet debit commit together. */
export async function completeLocalUploadUsage(subject: string, id: string, bytes: number, duration: number, at: Date, db?: Db) {
    return mutateBillingAccount(subject, (account, user) => {
        if (user.uploadReceipts?.[id]) return user;
        const local = account.localUsage;
        const reservation = local?.uploads[id];
        const accepted = reservation && local?.periods[reservation.acceptedPeriodId];
        const period = accepted?.billingMode === 'postpaid' ? accepted : local?.storageHoldPeriodId ? local.periods[local.storageHoldPeriodId] : undefined;
        if (!local || !reservation || !period || reservation.bytes !== bytes || user.uploadReservations?.[id] !== bytes) {
            throw new Error('The local upload reservation is unavailable.');
        }
        // Promotion was authorized against the retained-storage hold. Recover
        // an already-persisted recording without re-opening service or buying
        // additional usage if coverage expired before accounting completed.
        user.storageUsed = assertWalletAmount(user.storageUsed + bytes);
        delete local.uploads[id];
        delete user.uploadReservations[id];
        const previousStorage = period.storage.quantity;
        syncLocalStorage(account, period, user.storageUsed, false, true, false, at);
        recordStorageUsage(account, user, period, previousStorage, at);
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

/** Assess retained storage once when a metered month's window opens. */
export async function startMeteredStorageWindows(db: Db, scope: ProviderScope, now = new Date(), limit = 20) {
    const users = db.collection<User>(Collections.USERS);
    const due = await users.find({
        'localBilling.customer.provider': scope.provider, 'localBilling.customer.environment': scope.environment,
        'localBilling.customer.merchantAccount': scope.merchantAccount,
        'localBilling.state': 'active',
        'billingSettings.allowOverage': true,
        'billingRecovery': { $exists: false }, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        $and: [
            { $or: [{ storageUsed: { $gt: 0 } }, { 'billingAccount.postpaidStorageOpening.bytes': { $gt: 0 } }] },
            { $or: [{ 'localBilling.terms.usageMeters': { $exists: true } }, { 'localBilling.terms.postpaid': true }] },
            { $or: [
                { 'localBilling.paidThrough.start': { $lte: now }, 'localBilling.paidThrough.end': { $gt: now } },
                { 'localBilling.lifetimeUsage.status': 'active', 'localBilling.lifetimeUsage.currentPeriodEnd': { $gt: now } },
                { 'localBilling.source': 'lifetime', 'billingAccount.postpaidUsage.cycle.start': { $lte: now },
                    'billingAccount.postpaidUsage.cycle.end': { $gt: now }, 'billingAccount.postpaidUsage.closedAt': { $exists: false } },
            ] },
            { $or: [{ storagePeakPeriodEnd: null }, { storagePeakPeriodEnd: { $lte: now } }] },
            { $or: [{ meteredStorageCheckAt: { $exists: false } }, { meteredStorageCheckAt: { $lte: now } }] },
        ],
    }, { projection: { authSubject: 1 } }).sort({ storagePeakPeriodEnd: 1, _id: 1 }).limit(limit + 1).toArray();
    const result = { updated: 0, failed: 0, more: due.length > limit };
    for (const row of due.slice(0, limit)) {
        try {
            await mutateBillingAccount(row.authSubject, (account, user) => {
                const contract = user.localBilling;
                if ((contract?.terms.usageMeters || contract?.terms.postpaid) && contract.customer.provider === scope.provider
                    && contract.customer.environment === scope.environment && contract.customer.merchantAccount === scope.merchantAccount
                    && user.billingSettings.allowOverage) openLocalBillingPeriod(account, user, now);
            }, db);
            result.updated++;
        } catch {
            await users.updateOne({ _id: row._id }, { $set: { meteredStorageCheckAt: new Date(now.getTime() + 5 * 60_000) } });
            result.failed++;
        }
    }
    return result;
}

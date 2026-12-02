import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { lifetimeUsageCovers, localServiceCovers } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod, ensureLocalPeriod, quoteLocalStorageHold, reduceLocalStorageHold, releaseLocalStorageHold, syncLocalStorage, type LocalUsagePeriod } from '@/lib/billing/local-usage';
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
    if (!contract || !localServiceCovers(contract, at) || !lifetimeUsageCovers(contract, at)) {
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
    syncLocalStorage(account, period, user.storageUsed || 0, user.billingSettings.allowOverage);
    recordStorageUsage(account, user, period, previousStorage, at);
    user.transcriptionUsed = period.consumedSeconds;
    user.storagePeakUsed = period.storagePeakBytes;
    user.storagePeakPeriodEnd = period.end;
    return period;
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
    if (user.localBilling?.terms.usageMeters) return;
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
        if (attachLocalUploadIntent(account, user, id, bytes, at)) openLocalBillingPeriod(account, user, at);
    }, db);
}

export async function releaseLocalUploadUsage(subject: string, id: string, db?: Db) {
    return mutateBillingAccount(subject, (account, user) => {
        const local = account.localUsage;
        if (!local?.uploads[id]) return false;
        delete local.uploads[id];
        delete user.uploadReservations?.[id];
        if (!Object.keys(local.uploads).length) releaseLocalStorageHold(account);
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
        const period = local?.storageHoldPeriodId ? local.periods[local.storageHoldPeriodId] : undefined;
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
        syncLocalStorage(account, period, user.storageUsed, false, true);
        recordStorageUsage(account, user, period, previousStorage, at);
        user.storagePeakUsed = period.storagePeakBytes;
        user.storagePeakPeriodEnd = period.end;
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
        'localBilling.terms.usageMeters': { $exists: true }, 'localBilling.state': 'active',
        'billingSettings.allowOverage': true, storageUsed: { $gt: 0 },
        'billingRecovery': { $exists: false }, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
        $and: [
            { $or: [
                { 'localBilling.paidThrough.start': { $lte: now }, 'localBilling.paidThrough.end': { $gt: now } },
                { 'localBilling.lifetimeUsage.status': 'active', 'localBilling.lifetimeUsage.currentPeriodEnd': { $gt: now } },
            ] },
            { $or: [{ storagePeakPeriodEnd: { $exists: false } }, { storagePeakPeriodEnd: { $lte: now } }] },
            { $or: [{ meteredStorageCheckAt: { $exists: false } }, { meteredStorageCheckAt: { $lte: now } }] },
        ],
    }, { projection: { authSubject: 1 } }).sort({ storagePeakPeriodEnd: 1, _id: 1 }).limit(limit + 1).toArray();
    const result = { updated: 0, failed: 0, more: due.length > limit };
    for (const row of due.slice(0, limit)) {
        try {
            await mutateBillingAccount(row.authSubject, (account, user) => {
                const contract = user.localBilling;
                if (contract?.terms.usageMeters && contract.customer.provider === scope.provider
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

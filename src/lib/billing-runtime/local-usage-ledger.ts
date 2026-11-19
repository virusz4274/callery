import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { localServiceCovers } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod, ensureLocalPeriod, quoteLocalStorageHold, reduceLocalStorageHold, releaseLocalStorageHold, syncLocalStorage } from '@/lib/billing/local-usage';
import { BillingSyncPendingError, PrepaidFundingRequiredError } from '@/lib/billing/local-usage-errors';
import { assertWalletAmount, walletBalance } from '@/lib/billing/retail-wallet';
import { getBillingAccount, ledgerKey, mutateBillingAccount, type BillingAccount } from './account-ledger';

export function assertLocalBillingAdmission(account: BillingAccount, user: User, at: Date, storageRecovery = false) {
    const contract = user.localBilling;
    if (!contract || !localServiceCovers(contract, at)) throw new BillingSyncPendingError('Paid service for this usage window is being confirmed.');
    if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery?.purgingAt
        || user.billingRecovery && !storageRecovery || hasBlockingBillingReview(user.billingReview) || hasBlockingFinancialReview(account)) throw new Error('New usage is paused while billing is reviewed.');
    return contract;
}

/** Current retained storage is funded before work opens a new local window. */
export function openLocalBillingPeriod(account: BillingAccount, user: User, at: Date, storageRecovery = false) {
    const contract = assertLocalBillingAdmission(account, user, at, storageRecovery);
    const period = ensureLocalPeriod(account, contract, at);
    syncLocalStorage(account, period, user.storageUsed || 0, user.billingSettings.allowOverage);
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
    const contract = assertLocalBillingAdmission(account, user, at);
    const period = ensureLocalPeriod(account, contract, at);
    const local = account.localUsage!;
    const previous = local.uploads[id];
    if (user.uploadReceipts?.[id]) return;
    if (previous && previous.bytes !== bytes) throw new Error('The upload reservation has a different verified size.');
    const reservations = user.uploadReservations ??= {};
    if (!previous && reservations[id] !== undefined) throw new Error('An accepted upload belongs to its original billing engine.');
    if (!previous && Object.keys(reservations).length >= 10) throw new Error('The ten active upload limit was reached.');
    if (!previous && Object.values(reservations).reduce((sum, size) => sum + size, bytes) > 5 * 1024 ** 3) throw new Error('The staging byte limit was reached.');
    local.uploads[id] = { bytes, acceptedPeriodId: previous?.acceptedPeriodId || period.id };
    reservations[id] = bytes;
    return period;
}

/** Quote the extra paid reserve for an owned new staging request, leaving all existing holds unchanged. */
export function quoteUnacceptedLocalUpload(user: User, id: string, bytes: number, at: Date) {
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

/** Initial local activation only accepts Free Trial accounts without Stripe history. */
export function hasAcceptedTrialUpload(user: User, id: string, bytes: number) {
    return Boolean(user.localBilling && !user.stripeCustomerId && !user.stripeSubscriptionId && !user.stripeMetering
        && !user.billingRecovery?.purgingAt && user.uploadReservations?.[id] === bytes
        && !user.billingAccount?.localUsage?.uploads[id] && !user.billingAccount?.reservations[ledgerKey(`storage-upload:${id}`)]);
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
        syncLocalStorage(account, period, user.storageUsed, false);
        user.storagePeakUsed = period.storagePeakBytes;
        user.storagePeakPeriodEnd = period.end;
        user.totalRecordings += 1;
        user.totalDuration += duration;
        (user.uploadReceipts ??= {})[id] = at;
        return user;
    }, db);
}

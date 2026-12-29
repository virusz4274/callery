import type { User } from '@/lib/db/types';
import { MICROS_PER_CENT, storageMilliGiB } from './catalog';
import { currentLocalUsagePeriod, localUsageKey, localUsageWindow } from './local-usage';
import { storageAllowance } from './storage-addon';
import { quoteUsageQuantity } from './usage-tariff';
import { usageEnabled, type UsagePreferences } from './usage-preferences';
import { PostpaidUsageBlockedError } from './postpaid-usage';
import { BillingSyncPendingError } from './local-usage-errors';

/** One upload can have both a physical reservation and a billing hold. */
export function committedStorageBytes(user: User) {
    const staged = new Map(Object.entries(user.uploadReservations ?? {}));
    for (const [id, row] of Object.entries(user.billingAccount?.localUsage?.uploads ?? {})) {
        staged.set(id, Math.max(staged.get(id) ?? 0, row.bytes));
    }
    const total = [...staged.values()].reduce((sum, amount) => sum + amount, user.storageUsed);
    if (!Number.isSafeInteger(total) || total < 0) throw new BillingSyncPendingError('Refresh to confirm your current storage usage.');
    return total;
}

/** Price an opt-in without opening the month, earning usage or touching the ledger. */
export function retainedStoragePreview(user: User, at = new Date()) {
    const contract = user.localBilling;
    if (!contract) return;
    const window = localUsageWindow(contract, at);
    if (!window) return;
    const period = currentLocalUsagePeriod(user.billingAccount, contract, at);
    const opening = user.billingAccount?.postpaidStorageOpening;
    const bytes = user.storageUsed || 0;
    const stock = Math.max(bytes, opening && +opening.start === +window.start ? opening.bytes : 0);
    const allowance = period?.allowance.storageBytes ?? storageAllowance(contract);
    const renewal = contract.scheduledStorageAddon;
    const nextAllowance = renewal ? contract.allowance.storageBytes + (renewal.tier?.storageBytes ?? 0) : allowance;
    const committed = committedStorageBytes(user);
    if (stock <= allowance && committed <= nextAllowance) return;
    const cost = (excess: number) => quoteUsageQuantity(contract.tariffs.storage, storageMilliGiB(Math.max(0, excess))).floorMicros;
    const currentMicros = Math.max(0, cost(stock - allowance) - (period?.storage.grossEarnedMicros ?? 0));
    const monthlyMicros = cost(committed - nextAllowance);
    const id = localUsageKey(JSON.stringify([contract.contractId, window.id, stock, bytes, committed, allowance, nextAllowance, currentMicros, monthlyMicros]));
    return { id, currentMicros, monthlyMicros };
}

export function checkStorageConsent(user: User, usage: UsagePreferences, confirmation: unknown, at: Date) {
    if (!usage.storage) return;
    const preview = retainedStoragePreview(user, at);
    if (!preview) return;
    if (!usageEnabled(user, 'storage') && preview.id !== confirmation) {
        throw new BillingSyncPendingError('Review the updated price for your existing files in Billing before enabling storage.');
    }
    if (Math.max(preview.currentMicros, preview.monthlyMicros) > usage.monthlyLimitMinor * MICROS_PER_CENT) {
        throw new PostpaidUsageBlockedError('Your monthly spending limit cannot cover these files. Reduce storage, turn off paid storage or raise the limit.');
    }
}

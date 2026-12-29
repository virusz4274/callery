import type { LocalBillingAccount } from './local-account';
import type { PostpaidCycle } from './postpaid-usage';
import { assertBillingQuantity } from './amounts';

export interface StorageAddonTier {
    key: string;
    version: string;
    name: string;
    storageBytes: number;
    amountMinor: number;
}

/** Display by capacity without changing the key order used to verify catalog hashes. */
export function compareStoragePacks(a: Pick<StorageAddonTier, 'storageBytes' | 'amountMinor'>, b: Pick<StorageAddonTier, 'storageBytes' | 'amountMinor'>) {
    return a.storageBytes - b.storageBytes || a.amountMinor - b.amountMinor;
}

export interface ScheduledStorageAddon {
    id: string;
    effectiveAt: Date;
    tier: StorageAddonTier | null;
}

export function storageAllowance(account: LocalBillingAccount) {
    return assertBillingQuantity(account.allowance.storageBytes + (account.paidThrough?.storageAddon?.storageBytes ?? 0));
}

export function storageAddonForRenewal(account: LocalBillingAccount, cycle: PostpaidCycle) {
    const scheduled = account.scheduledStorageAddon;
    if (scheduled && +scheduled.effectiveAt === +cycle.end) {
        return { storageAddonChangeId: scheduled.id, ...(scheduled.tier ? { storageAddon: scheduled.tier } : {}) };
    }
    const storageAddon = account.paidThrough?.storageAddon;
    return storageAddon ? { storageAddon } : undefined;
}

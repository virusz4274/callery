import { resolveFundingSource } from '@/lib/billing/funding-source';
import type { User } from '@/lib/db/types';
import { currentLocalUsagePeriod, reservedIncludedSeconds } from '@/lib/billing/local-usage';

/** Internal is an explicit administrator entitlement, not a large numeric quota. */
export function hasUnlimitedTranscription(user: Pick<User, 'billingEntitlement' | 'planKey'>, managed: boolean): boolean {
    if (user.planKey !== 'internal') return false;
    if (!managed) return true;
    try { return resolveFundingSource(user, true) === 'internal'; }
    catch { return false; }
}

/** Total processed audio includes paid overage; it is not the same counter as
 * successfully consumed included allowance when concurrent work completes. */
export function getTranscriptionAllowanceUsed(user: Pick<User, 'billingAccount' | 'transcriptionUsed' | 'transcriptionAllocation' | 'localBilling'> & Pick<User, 'billingEntitlement' | 'planKey'>): number {
    if (user.localBilling) return currentLocalUsagePeriod(user.billingAccount, user.localBilling)?.includedSeconds ?? 0;
    return user.transcriptionUsed;
}

export function getTranscriptionAllowanceReserved(user: Pick<User, 'localBilling' | 'billingAccount'>): number {
    const ledger = user.billingAccount;
    if (!user.localBilling) {
        return Object.values(ledger?.includedAudio ?? {}).reduce((sum, row) => sum + (row.releasedAt ? 0 : row.consumedSeconds), 0);
    }
    const period = currentLocalUsagePeriod(ledger, user.localBilling);
    return period && ledger?.localUsage ? reservedIncludedSeconds(ledger.localUsage, period) : 0;
}

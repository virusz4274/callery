import { resolveFundingSource } from '@/lib/billing/funding-source';
import type { User } from '@/lib/db/types';
import { currentLocalUsagePeriod } from '@/lib/billing/local-usage';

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

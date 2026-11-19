import { resolveFundingSource, type BillingEntitlementIdentity } from '@/lib/billing/funding-source';
import type { User } from '@/lib/db/types';
import { currentLocalUsagePeriod } from '@/lib/billing/local-usage';

/** Internal is an explicit administrator entitlement, not a large numeric quota. */
export function hasUnlimitedTranscription(user: BillingEntitlementIdentity, managed: boolean): boolean {
    if (user.planKey !== 'internal') return false;
    if (!managed) return true;
    try { return resolveFundingSource(user, true) === 'internal'; }
    catch { return false; }
}

/** Total processed audio includes paid overage; it is not the same counter as
 * successfully consumed included allowance when concurrent work completes. */
export function getTranscriptionAllowanceUsed(user: Pick<User, 'billingAccount' | 'transcriptionUsed' | 'transcriptionAllocation' | 'localBilling'> & BillingEntitlementIdentity): number {
    if (user.localBilling) return currentLocalUsagePeriod(user.billingAccount, user.localBilling)?.includedSeconds ?? 0;
    const source = resolveFundingSource(user, true);
    if (source !== 'customer') return user.transcriptionUsed || 0;
    const account = user.billingAccount;
    const period = account?.currentPeriodId ? account.periods[account.currentPeriodId] : undefined;
    return period?.includedConsumedSeconds ?? Math.min(user.transcriptionUsed || 0, user.transcriptionAllocation);
}

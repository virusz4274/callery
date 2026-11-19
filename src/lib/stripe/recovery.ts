import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { deleteFromR2 } from '@/lib/r2';
import { getStripe } from '@/lib/stripe';
import { processArchiveRecovery } from '@/lib/billing-runtime/archive-recovery';
import { refreshBillingForPurge } from './reconcile';
import { ensureBillingPeriod } from './ledger';
import { sourcePlanUsableWhileAwaitingPayment } from './billing-types';
import { resolveFundingSource } from './funding-source';

export { RECOVERY_DAYS, RECOVERY_WARNING_DAYS, expiredTrialStart, recoveryDeadline, recoveryWarningDays } from '@/lib/billing-runtime/archive-recovery';
export { processLocalBillingRecovery } from '@/lib/billing-runtime/local-billing-recovery';

export function hasUnpaidService(user: User): boolean {
    if (resolveFundingSource(user, true) === 'internal') return false;
    return Object.keys(user.stripePaymentIssues || {}).length > 0
        || ['past_due', 'unpaid', 'canceled', 'incomplete_expired'].includes(user.stripeSubscriptionStatus || '')
        || (user.billingOperation?.state === 'awaiting_payment' && !sourcePlanUsableWhileAwaitingPayment(user));
}

export function processBillingRecovery(db: Db, limit = 50, removeObject = deleteFromR2, scope: 'all' | 'unlinked_trial' = 'all') {
    return processArchiveRecovery(db, limit, removeObject, scope === 'all' ? {
        isInternal: user => resolveFundingSource(user, true) === 'internal',
        hasUnpaidService,
        fundRetainedUsage: ensureBillingPeriod,
        restoreBeforePurge: async (subject, database) => (await refreshBillingForPurge(subject, { db: database, stripe: getStripe() })).funded,
    } : undefined);
}

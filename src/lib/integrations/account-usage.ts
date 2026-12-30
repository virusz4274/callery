import { hasBillingIssue, isBillingEnabled, isTrialExpired } from '@/lib/access-control-common';
import { storageAllowance } from '@/lib/billing/storage-addon';
import { getPlanDisplayName } from '@/lib/plans';
import { getTranscriptionAllowanceReserved, getTranscriptionAllowanceUsed } from '@/lib/transcription/quota-policy';
import type { ApiActor } from './tokens';

/** A read-only snapshot for the credential owner. Admission and reservations still run per operation. */
export function accountUsage({ user, principal }: ApiActor, now = new Date()) {
    if (!isBillingEnabled() || !principal.scopes.includes('account:usage')) return;
    const account = user.localBilling;
    const trial = !account && user.billingEntitlement?.source === 'trial';
    const end = trial ? user.trialEndsAt : account?.source === 'subscription' ? account.paidThrough?.end : undefined;
    const status = isTrialExpired(user, now) || account?.state === 'ended' ? 'expired'
        : hasBillingIssue(user, now) ? 'attention'
        : trial ? 'trial'
        : account?.cancelAtPeriodEnd ? 'ending'
        : 'active';
    return {
        name: account?.terms.displayName ?? getPlanDisplayName(account?.terms.planKey ?? user.planKey),
        status,
        ...(end instanceof Date && Number.isFinite(+end) && { accessUntil: end.toISOString() }),
        transcriptionUsed: getTranscriptionAllowanceUsed(user, now),
        transcriptionReserved: getTranscriptionAllowanceReserved(user, now),
        transcriptionAllocation: account?.allowance.transcriptionSeconds ?? user.transcriptionAllocation,
        storageAllowance: account ? storageAllowance(account) : user.storageAllocation,
    };
}

import { usageEnabled } from './billing/usage-preferences';
import { publicEnv } from './public-env';
import type { User } from './db/types';
import type { AccessResult } from './access-control-types';
import { hasBlockingBillingReview } from './billing/financial-review';
import { lifetimeUsageCovers, localServiceCovers } from './billing/local-account';

export function isBillingEnabled(): boolean { return publicEnv.NEXT_PUBLIC_ENABLE_BILLING; }

export function isTrialExpired(user: User, now = new Date()): boolean {
    if (!isBillingEnabled() || user.localBilling || user.billingEntitlement?.source !== 'trial') return false;
    return !(user.trialEndsAt instanceof Date) || !Number.isFinite(user.trialEndsAt.getTime()) || now >= user.trialEndsAt;
}

export function checkUserAccess(user: User): AccessResult {
    if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending) {
        return { allowed: false, reason: 'Account disabled.' };
    }
    return { allowed: true };
}

/** Only new paid operations use this policy. */
export function hasBillingIssue(user: User, now = new Date()): AccessResult | null {
    const blocked = (reason: string): AccessResult => ({ allowed: false, reason });
    if (hasBlockingBillingReview(user.billingReview)) {
        return blocked('Your billing account needs review. Contact support before starting new usage.');
    }
    if (user.billingRecovery?.purgingAt) return blocked('Archive deletion is already in progress. Contact your administrator before starting new work.');
    if (user.localBilling) {
        if (user.billingRecovery) return blocked('Restore funded billing before starting new usage. Your archive remains available during recovery.');
        if (!lifetimeUsageCovers(user.localBilling, now, user.billingAccount?.postpaidUsage)) return blocked('Set up or restore Lifetime usage billing before starting new work.');
        return localServiceCovers(user.localBilling, now) ? null
            : blocked('Paid service must be confirmed before starting new uploads or transcription.');
    }
    const source = user.billingEntitlement?.source;
    return source === 'admin' || source === 'trial' ? null
        : blocked('Your billing entitlement needs verification. Contact support before starting new usage.');
}

export function canUsePaidOverage(user: User, resource: 'transcription' | 'storage' = 'transcription'): boolean {
    return Boolean(user.localBilling && usageEnabled(user, resource) && !hasBillingIssue(user));
}

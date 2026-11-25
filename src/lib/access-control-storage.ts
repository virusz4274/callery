import type { User } from './db/types';
import type { AccessResult } from './access-control-types';
import { formatBytes } from './access-control-format';
import { hasBillingIssue, isTrialExpired, isBillingEnabled, checkUserAccess, canUsePrepaidOverage } from './access-control-common';
import { isFreeTrialPlanKey } from './plans';

export function checkStorageAccess(user: User, bytesToAdd: number): AccessResult {
    const account = checkUserAccess(user);
    if (!account.allowed) return account;
    if (!Number.isFinite(bytesToAdd) || bytesToAdd < 0) return { allowed: false, reason: 'Invalid upload size.' };

    if (!isBillingEnabled()) {
        return { allowed: true };
    }


    if (isTrialExpired(user)) {
        return {
            allowed: false,
            reason: 'Your free trial has expired. Please upgrade to continue uploading.',
        };
    }

    const billingIssue = hasBillingIssue(user);
    if (billingIssue) {
        return billingIssue;
    }

    const currentUsage = user.storageUsed;
    const allocation = user.localBilling?.allowance.storageBytes ?? user.storageAllocation;
    const newUsage = currentUsage + bytesToAdd;

    if (!user.localBilling && isFreeTrialPlanKey(user.planKey)) {
        if (newUsage > allocation) {
            return {
                allowed: false,
                reason: `Storage limit exceeded for Free Trial (${formatBytes(allocation)}). Please upgrade for unlimited storage.`,
            };
        }

        return { allowed: true };
    }

    const allowOverage = canUsePrepaidOverage(user);
    if (!allowOverage && newUsage > allocation) {
        return {
            allowed: false,
            reason: `Storage limit exceeded (${formatBytes(allocation)}). Enable 'Pay Per Usage' in settings to upload more.`,
        };
    }

    return { allowed: true };
}

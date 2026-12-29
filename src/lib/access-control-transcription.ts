import type { User } from './db/types';
import type { AccessResult } from './access-control-types';
import { hasBillingIssue, isTrialExpired, isBillingEnabled, checkUserAccess, canUsePaidOverage } from './access-control-common';
import { formatWeightedMinutes } from './utils/billing';
import { isFreeTrialPlanKey } from './plans';
import { getTranscriptionAllowanceReserved, getTranscriptionAllowanceUsed, hasUnlimitedTranscription } from './transcription/quota-policy';

export function checkTranscriptionAccess(user: User, secondsToAdd: number): AccessResult {
    const account = checkUserAccess(user);
    if (!account.allowed) return account;
    if (!Number.isFinite(secondsToAdd) || secondsToAdd < 0) return { allowed: false, reason: 'Invalid transcription duration.' };

    if (!isBillingEnabled()) {
        return { allowed: true };
    }


    if (isTrialExpired(user)) {
        return {
            allowed: false,
            reason: 'Your free trial has expired. Please upgrade to continue transcribing.',
        };
    }

    const billingIssue = hasBillingIssue(user);
    if (billingIssue) {
        return billingIssue;
    }
    if (hasUnlimitedTranscription(user, true)) return { allowed: true };

    const currentUsage = getTranscriptionAllowanceUsed(user) + getTranscriptionAllowanceReserved(user);
    const allocation = user.localBilling?.allowance.transcriptionSeconds ?? user.transcriptionAllocation;
    const newUsage = currentUsage + secondsToAdd;

    if (!user.localBilling && isFreeTrialPlanKey(user.planKey)) {
        if (newUsage > allocation) {
            const remaining = Math.max(0, allocation - currentUsage);
            return {
                allowed: false,
                reason: `Transcription limit exceeded for Free Trial. You have ${formatWeightedMinutes(remaining)} of weighted transcription time remaining.`,
            };
        }

        return { allowed: true };
    }

    const allowOverage = canUsePaidOverage(user, 'transcription');
    if (!allowOverage && newUsage > allocation) {
        const remaining = Math.max(0, allocation - currentUsage);
        return {
            allowed: false,
            reason:
                remaining > 0
                    ? `Transcription limit exceeded. You have ${formatWeightedMinutes(remaining)} of weighted transcription time remaining.`
                    : user.billingEntitlement?.source === 'admin'
                        ? 'Your administrator-provided transcription quota is exhausted. Contact your administrator.'
                        : `Transcription limit exceeded. Enable 'Pay Per Usage' in settings to transcribe more.`,
        };
    }

    return { allowed: true };
}

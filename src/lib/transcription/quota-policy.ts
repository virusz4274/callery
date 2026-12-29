import { utcMonthBoundary } from '@/lib/billing/calendar';
import type { User } from '@/lib/db/types';
import { currentLocalUsagePeriod, reservedIncludedSeconds } from '@/lib/billing/local-usage';
import { PLAN_KEYS } from '@/lib/plans';
export { hasUnlimitedInternalAccess as hasUnlimitedTranscription } from '@/lib/billing/funding-source';

type Grant = Pick<User, 'billingEntitlement' | 'planKey' | 'localBilling' | 'grantTranscriptionStart'>;

/** Use the original grant anniversary. Clamping January 31 to February must not shift March. */
export function grantTranscriptionPeriod(user: Grant, at = new Date()) {
    const grant = user.billingEntitlement;
    if (user.localBilling || grant?.source !== 'admin' || user.planKey === PLAN_KEYS.INTERNAL || grant.reference === 'selfhost-default-plan') return;
    if (!user.grantTranscriptionStart) return;
    const anchor = grant.grantedAt;
    if (!(anchor instanceof Date) || !Number.isFinite(+anchor) || at < anchor) return;
    let offset = (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + at.getUTCMonth() - anchor.getUTCMonth();
    if (utcMonthBoundary(anchor, offset) > at) offset--;
    return { start: utcMonthBoundary(anchor, offset), end: utcMonthBoundary(anchor, offset + 1) };
}

/** Total processed audio includes paid overage; it is not the same counter as
 * successfully consumed included allowance when concurrent work completes. */
export function getTranscriptionAllowanceUsed(user: Grant & Pick<User, 'billingAccount' | 'transcriptionUsed'>, at = new Date()): number {
    if (user.localBilling) return currentLocalUsagePeriod(user.billingAccount, user.localBilling, at)?.includedSeconds ?? 0;
    const period = grantTranscriptionPeriod(user, at);
    if (period && user.grantTranscriptionStart! < period.start) return 0;
    return user.transcriptionUsed;
}

export function getTranscriptionAllowanceReserved(user: Grant & Pick<User, 'billingAccount'>, at = new Date()): number {
    const ledger = user.billingAccount;
    if (!user.localBilling) {
        const period = grantTranscriptionPeriod(user, at);
        return Object.values(ledger?.includedAudio ?? {}).reduce((sum, row) =>
            row.releasedAt || (period && (row.acceptedAt < period.start || row.acceptedAt >= period.end)) ? sum : sum + row.consumedSeconds, 0);
    }
    const period = currentLocalUsagePeriod(ledger, user.localBilling, at);
    return period && ledger?.localUsage ? reservedIncludedSeconds(ledger.localUsage, period) : 0;
}

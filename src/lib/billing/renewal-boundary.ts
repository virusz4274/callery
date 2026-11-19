import { localServiceCovers, type LocalBillingAccount } from './local-account';
import { localUsageWindow } from './local-usage';
import type { RenewalRecoveryTarget } from './providers/contract';

// Leave enough time for the provider to receive a schedule before the intended renewal.
export const RENEWAL_SCHEDULE_MARGIN_MS = 60_000;

export function expectedRenewalTarget(account: LocalBillingAccount): RenewalRecoveryTarget | undefined {
    const start = account.paidThrough?.end;
    const interval = account.terms.interval;
    if (account.source !== 'subscription' || !account.subscription || !start || interval === 'lifetime') return;
    let end = start;
    for (let index = 0; index < (interval === 'year' ? 12 : 1); index++) {
        const window = localUsageWindow(account, end);
        if (!window || window.start.valueOf() !== end.valueOf()) return;
        end = window.end;
    }
    return { customer: account.customer, subscription: account.subscription, offer: account.offer,
        startsAt: start.toISOString(), endsAt: end.toISOString(), interval, principal: account.terms.price };
}

export function canScheduleAtRenewal(account: LocalBillingAccount, at = new Date()): boolean {
    const end = account.paidThrough?.end;
    if (account.source !== 'subscription' || !account.subscription || !end || account.cancelAtPeriodEnd
        || !localServiceCovers(account, at) || end.valueOf() - at.valueOf() <= RENEWAL_SCHEDULE_MARGIN_MS) return false;
    if (account.terms.interval === 'year') return localUsageWindow(account, end)?.start.valueOf() === end.valueOf();
    return account.terms.interval === 'month' && localUsageWindow(account, at)?.end.valueOf() === end.valueOf();
}

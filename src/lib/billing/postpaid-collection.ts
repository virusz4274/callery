import { MICROS_PER_CENT } from './catalog';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from './amounts';
import { nextPostpaidCycle, POSTPAID_MINIMUM_MINOR, POSTPAID_THRESHOLD_MINOR, type PostpaidChargeQuote, type PostpaidUsage } from './postpaid-usage';

export type PostpaidCollectionAction = PostpaidChargeQuote | { kind: 'advance'; nextCycle: NonNullable<PostpaidChargeQuote['nextCycle']> }
    | { kind: 'close' } | { kind: 'review' };

/** Use fixed $5 collections before the boundary and include every unpaid cent on the due-cycle bill. */
export function nextPostpaidCollection(state: PostpaidUsage, now: Date, closing: boolean,
    pack?: Pick<PostpaidChargeQuote, 'storageAddon' | 'storageAddonChangeId'>): PostpaidCollectionAction | undefined {
    if (state.closedAt || state.pending || state.issue || state.paymentConflict) return;
    const usageMinor = Math.floor(state.outstandingMicros / MICROS_PER_CENT);
    const { cycle } = state;
    if (closing) {
        if (state.reservedMicros) return;
        if (usageMinor < POSTPAID_MINIMUM_MINOR) return { kind: 'close' };
        return { kind: 'final', cycle, baseMinor: 0, usageMinor, amountMinor: usageMinor };
    }
    if (cycle.end > now) return usageMinor >= POSTPAID_THRESHOLD_MINOR ? {
        kind: 'threshold', cycle, baseMinor: 0, usageMinor: POSTPAID_THRESHOLD_MINOR, amountMinor: POSTPAID_THRESHOLD_MINOR,
    } : undefined;
    const nextCycle = nextPostpaidCycle(state);
    // An interrupted worker never submits multiple renewals for elapsed, uncovered billing cycles.
    if (!nextCycle || nextCycle.end <= now) return { kind: 'review' };
    const amountMinor = state.baseMinor + (pack?.storageAddon?.amountMinor ?? 0) + usageMinor;
    if (amountMinor > MAX_PAYMENT_PRINCIPAL_MINOR) return { kind: 'review' };
    if (amountMinor < POSTPAID_MINIMUM_MINOR) return { kind: 'advance', nextCycle };
    return { kind: 'renewal', cycle, nextCycle, baseMinor: state.baseMinor, usageMinor, amountMinor, ...pack };
}

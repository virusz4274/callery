import { finalPostpaidChargeMinor, postpaidMonthlyMinimumMinor } from '../../../shared/postpaid-terms';
import { MICROS_PER_CENT } from './catalog';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from './amounts';
import { nextPostpaidCycle, postpaidThresholdMinor, type PostpaidChargeQuote, type PostpaidUsage } from './postpaid-usage';

export type PostpaidCollectionAction = PostpaidChargeQuote | { kind: 'advance'; nextCycle: NonNullable<PostpaidChargeQuote['nextCycle']> }
    | { kind: 'close' } | { kind: 'review' };

/** Collect fixed threshold amounts before the boundary and carry subminimum balances into the next period. */
export function nextPostpaidCollection(state: PostpaidUsage, now: Date, closing: boolean,
    pack?: Pick<PostpaidChargeQuote, 'storageAddon' | 'storageAddonChangeId'>): PostpaidCollectionAction | undefined {
    if (state.closedAt || state.pending || state.issue || state.paymentConflict) return;
    const usageMinor = Math.floor(state.outstandingMicros / MICROS_PER_CENT);
    const { cycle } = state;
    if (closing) {
        if (state.reservedMicros) return;
        if (!finalPostpaidChargeMinor(usageMinor)) return { kind: 'close' };
        return { kind: 'final', cycle, baseMinor: 0, usageMinor, amountMinor: usageMinor };
    }
    const thresholdMinor = postpaidThresholdMinor(state.baseMinor === 0);
    if (cycle.end > now) return usageMinor >= thresholdMinor ? {
        kind: 'threshold', cycle, baseMinor: 0, usageMinor: thresholdMinor, amountMinor: thresholdMinor,
    } : undefined;
    const nextCycle = nextPostpaidCycle(state);
    // An interrupted worker never submits multiple renewals for elapsed, uncovered billing cycles.
    if (!nextCycle || nextCycle.end <= now) return { kind: 'review' };
    const amountMinor = state.baseMinor + (pack?.storageAddon?.amountMinor ?? 0) + usageMinor;
    if (amountMinor > MAX_PAYMENT_PRINCIPAL_MINOR) return { kind: 'review' };
    if (amountMinor < postpaidMonthlyMinimumMinor(state.baseMinor === 0)) return { kind: 'advance', nextCycle };
    return { kind: 'renewal', cycle, nextCycle, baseMinor: state.baseMinor, usageMinor, amountMinor, ...pack };
}

import { finalPostpaidChargeMinor, POSTPAID_MINIMUM_MINOR, USAGE_TERMS } from '../../../shared/postpaid-terms';
import { utcMonthBoundary } from './calendar';
import { MICROS_PER_CENT } from './catalog';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from './amounts';
import { nextPostpaidCycle, collectionThreshold, validUsagePlan, type PostpaidChargeQuote, type PostpaidUsage } from './postpaid-usage';

export type PostpaidCollectionAction = PostpaidChargeQuote | { kind: 'advance'; nextCycle: NonNullable<PostpaidChargeQuote['nextCycle']> }
    | { kind: 'close' } | { kind: 'review' };

/** Storage is assessed monthly even when collection is quarterly. Anchor to the original UTC day. */
export function nextUsageInvoiceAt(state: PostpaidUsage) {
    if (state.usagePlan !== 'lifetime') return state.cycle.end;
    const months = (state.cycle.end.getUTCFullYear() - state.anchorAt.getUTCFullYear()) * 12
        + state.cycle.end.getUTCMonth() - state.anchorAt.getUTCMonth();
    return utcMonthBoundary(state.anchorAt, Math.ceil(months / 3) * 3);
}

/** Collect only delivered usage. A large retained balance can require an earlier settlement. */
export function nextPostpaidCollection(state: PostpaidUsage, now: Date, closing: boolean,
    pack?: Pick<PostpaidChargeQuote, 'storageAddon' | 'storageAddonChangeId'>, nextStorageMicros = 0): PostpaidCollectionAction | undefined {
    if (state.closedAt || state.pending || state.issue || state.paymentConflict) return;
    if (!validUsagePlan(state)) return { kind: 'review' };
    const usageMinor = Math.floor(state.outstandingMicros / MICROS_PER_CENT);
    const { cycle } = state;
    if (closing) {
        if (state.reservedMicros) return;
        if (!finalPostpaidChargeMinor(usageMinor)) return { kind: 'close' };
        return { kind: 'final', cycle, baseMinor: 0, usageMinor, amountMinor: usageMinor };
    }
    const thresholdMinor = collectionThreshold(state);
    if (cycle.end > now) return usageMinor >= thresholdMinor ? {
        kind: 'threshold', cycle, baseMinor: 0, usageMinor, amountMinor: usageMinor,
    } : undefined;
    const nextCycle = nextPostpaidCycle(state);
    // An interrupted worker never submits multiple renewals for elapsed, uncovered billing cycles.
    if (!nextCycle || nextCycle.end <= now) return { kind: 'review' };
    const amountMinor = state.baseMinor + (pack?.storageAddon?.amountMinor ?? 0) + usageMinor;
    if (amountMinor > MAX_PAYMENT_PRINCIPAL_MINOR) return { kind: 'review' };
    if (state.usagePlan === 'lifetime') {
        const ceiling = USAGE_TERMS.lifetime.ceilingMinor * MICROS_PER_CENT;
        const withinCeiling = state.outstandingMicros + state.reservedMicros + nextStorageMicros <= ceiling;
        // Wait for unfinished deliveries if even collecting all payable usage cannot fund the opening.
        const residual = usageMinor < POSTPAID_MINIMUM_MINOR ? state.outstandingMicros : state.outstandingMicros % MICROS_PER_CENT;
        if (residual + state.reservedMicros + nextStorageMicros > ceiling) {
            return state.reservedMicros ? undefined : { kind: 'review' };
        }
        if (usageMinor < POSTPAID_MINIMUM_MINOR ||
            (usageMinor < thresholdMinor && withinCeiling && nextUsageInvoiceAt(state) > cycle.end)) {
            return { kind: 'advance', nextCycle };
        }
    }
    return { kind: 'renewal', cycle, nextCycle, baseMinor: state.baseMinor, usageMinor, amountMinor, ...pack };
}

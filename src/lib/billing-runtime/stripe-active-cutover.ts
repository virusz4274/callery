import type Stripe from 'stripe';

export interface StripePaidCoverage {
    invoice: string;
    price: string;
    startsAt: number;
    endsAt: number;
}

export type StripeCutoverCancellation = 'explicit_paid_period_end' | 'aligned_period_end_flag';

/** Confirm the existing Stripe schedule without ending the contract or changing paid access. */
export function verifyActiveStripeCutover(subscription: Stripe.Subscription, paid: StripePaidCoverage, observedAt: Date, meterPrices?: [string, string]) {
    const observedSeconds = observedAt.getTime() / 1_000;
    if (subscription.status !== 'active' || subscription.ended_at || subscription.collection_method !== 'charge_automatically'
        || subscription.billing_mode?.type !== 'flexible' || subscription.pause_collection || subscription.pending_update
        || subscription.schedule) return { blocker: 'source_active_contract_has_conflicting_collection_state' } as const;
    const items = subscription.items?.data;
    const bases = items?.filter(item => item.price.recurring?.usage_type !== 'metered');
    const base = bases?.[0];
    if (!items || subscription.items.has_more !== false || bases?.length !== 1 || !base
        || base.price.id !== paid.price || base.price.currency !== 'usd' || base.quantity !== 1
        || base.price.recurring?.usage_type !== 'licensed' || base.price.recurring.interval_count !== 1
        || !['month', 'year'].includes(base.price.recurring.interval)
        || base.current_period_start !== paid.startsAt || base.current_period_end !== paid.endsAt
        || observedSeconds < paid.startsAt || observedSeconds >= paid.endsAt) {
        return { blocker: 'source_active_paid_item_or_boundary_mismatch' } as const;
    }
    const meters = new Set(items.filter(({ price }) => price.currency === 'usd' && price.recurring?.usage_type === 'metered'
        && price.recurring.interval === 'month' && price.recurring.interval_count === 1 && price.recurring.meter).map(item => item.price.id));
    if (!meterPrices || items.length !== 3 || meters.size !== 2 || !meterPrices.every(id => meters.has(id))) {
        return { blocker: 'source_active_metering_unverified' } as const;
    }
    if (subscription.cancel_at != null) {
        return subscription.cancel_at === paid.endsAt ? { cancellation: 'explicit_paid_period_end' as const }
            : { blocker: 'source_cancellation_does_not_match_paid_through' as const };
    }
    if (!subscription.cancel_at_period_end) return { blocker: 'source_period_end_cancellation_unconfirmed' } as const;
    // A flag by itself does not identify the intended boundary of a mixed-interval contract.
    if (items.some(item => item.current_period_end !== paid.endsAt)) return { blocker: 'source_mixed_interval_cancellation_ambiguous' } as const;
    return { cancellation: 'aligned_period_end_flag' } as const;
}

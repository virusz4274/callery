import type { ExternalReference, ImmediatePlanChangePreview, Money, RenewalRecoveryTarget, RenewalRetryQuote, UsageMeters } from './providers/contract';
import type { UsageTariffPair } from './usage-tariff';
import { postpaidUsageCovers, type PostpaidUsage } from './postpaid-usage';
export interface LifetimeConversionCheckout {
    sourceContractId: string;
    sourceSubscription: ExternalReference<'subscription'>;
    sourceOffer: ExternalReference<'offer'>;
    quotedCoverageEnd: string;
    quotedStorageBytes: number;
    quotedStorageMicros: number;
}

export interface ReplacementSubscriptionCheckout {
    sourceContractId: string;
    sourceSubscription: ExternalReference<'subscription'>;
    sourceOffer: ExternalReference<'offer'>;
    sourceInitialPayment: ExternalReference<'payment'>;
    sourceCoverage: { startsAt: string; endsAt: string; payment: ExternalReference<'payment'> };
}

export interface LocalBillingOffer {
    planKey: string;
    displayName?: string;
    catalogVersion: string;
    offer: ExternalReference<'offer'>;
    price: Money;
    interval: 'month' | 'year' | 'lifetime';
    tariffs: UsageTariffPair;
    allowance: { storageBytes: number; transcriptionSeconds: number };
    usageMeters?: UsageMeters;
    postpaid?: true;
    lifetimeUsageOffer?: ExternalReference<'offer'>;
    conversion?: LifetimeConversionCheckout;
    replacement?: ReplacementSubscriptionCheckout;
}

export interface LocalLifetimeConversion {
    operationId: string;
    state: 'paid' | 'payment_review' | 'applied';
    payment: ExternalReference<'payment'>;
    terms: LocalBillingOffer & { conversion: LifetimeConversionCheckout };
    paidAt: Date;
    sourceCoverage?: NonNullable<LocalBillingAccount['paidThrough']>;
    sourceInitialPayment?: ExternalReference<'payment'>;
}

export interface LocalPlanChange {
    id: string;
    state: 'quoted' | 'submitting' | 'scheduled' | 'canceling' | 'needs_review' | 'applied' | 'canceled';
    effectiveAt: Date;
    expiresAt: Date;
    sourceVersion: string;
    target: LocalBillingOffer;
    retainedStorageBytes: number;
    storageOverageConsent: boolean;
    remoteChangeId?: string;
    appliedPayment?: ExternalReference<'payment'>;
    immediateQuote?: ImmediatePlanChangePreview & { sourcePayment: ExternalReference<'payment'> };

}

export interface LocalRenewalRecovery {
    id: string;
    state: 'quoted' | 'submitting' | 'submitted' | 'declined';
    target: RenewalRecoveryTarget;
    quote: RenewalRetryQuote;
    expiresAt: Date;
    confirmedAt?: Date;
    retryPayment?: ExternalReference<'payment'>;
}

export interface LocalPendingRenewal {
    start: Date;
    end: Date;
    payment: ExternalReference<'payment'>;
    adverse?: 'review' | 'refunded';
}

export type LocalUsageTariffRollout = {
    id: string;
    sourceOfferVersion: string;
    tariffs: UsageTariffPair;
} & ({ state: 'notifying' } | { state: 'scheduled' | 'applied'; noticedAt: Date; effectiveAt: Date; appliedAt?: Date });

export interface LocalBillingAccount {
    version: 1;
    contractId: string;
    source: 'subscription' | 'lifetime';
    state: 'active' | 'ended' | 'review';
    customer: ExternalReference<'customer'>;
    subscription?: ExternalReference<'subscription'>;
    lifetimeUsageOffer?: ExternalReference<'offer'>;
    lifetimeUsageCheckout?: { operationId: string; startedAt: Date; checkout?: ExternalReference<'checkout'>; url?: string; nextCheckAt?: Date; reviewRequired?: true };
    lifetimeUsage?: {
        subscription: ExternalReference<'subscription'>;
        currentPeriodStart: Date;
        currentPeriodEnd: Date;
        status: 'pending' | 'active' | 'payment_due' | 'paused' | 'ended' | 'unknown';
        cancelAtPeriodEnd?: boolean;
        nextCheckAt?: Date;
        payment?: ExternalReference<'payment'>;
    };
    cancelAtPeriodEnd?: boolean;
    planChange?: LocalPlanChange;
    lifetimeConversion?: LocalLifetimeConversion;
    renewalRecovery?: LocalRenewalRecovery;
    /** Verified early renewal awaiting a fresh payment read at the current paid boundary. */
    pendingRenewal?: LocalPendingRenewal;
    /** Exact fully returned early payments that never funded service. */
    refundedEarlyRenewals?: Record<string, Pick<LocalPendingRenewal, 'start' | 'end' | 'payment'>>;
    usageTariffRollout?: LocalUsageTariffRollout;
    reversalReviews?: Record<string, {
        payment: ExternalReference<'payment'>;
        reason: 'pending' | 'unverified' | 'reserved_wallet_value' | 'consumed_wallet_value' | 'paid_service_reversed';
        debtMicros?: number;
    }>;
    reversalPausedAccess?: true;
    offer: ExternalReference<'offer'>;
    terms: Pick<LocalBillingOffer, 'planKey' | 'displayName' | 'catalogVersion' | 'price' | 'interval' | 'usageMeters' | 'postpaid'>;
    paidThrough?: { start: Date; end: Date; payment: ExternalReference<'payment'> };
    initialPayment: ExternalReference<'payment'>;
    activatedAt: Date;
    /** A verified full-price plan change at renewal can start a new monthly usage anchor. */
    usageAnchorAt?: Date;
    tariffs: UsageTariffPair;
    allowance: LocalBillingOffer['allowance'];
}

export function lifetimeUsageCovers(account: LocalBillingAccount, at = new Date(), postpaid?: PostpaidUsage) {
    if (account.source !== 'lifetime') return true;
    if (account.terms.postpaid) return postpaid?.contractId === account.contractId && postpaidUsageCovers(postpaid, at);
    if (!account.terms.usageMeters) return true;
    const usage = account.lifetimeUsage;
    return Boolean(usage?.status === 'active' && usage.currentPeriodStart <= at && at < usage.currentPeriodEnd);
}

export function localServiceCovers(account: LocalBillingAccount, at = new Date()): boolean {
    if (account.version !== 1 || account.state !== 'active' || !(at instanceof Date) || !Number.isFinite(at.valueOf())
        || !(account.activatedAt instanceof Date) || !Number.isFinite(account.activatedAt.valueOf()) || at < account.activatedAt) return false;
    if (account.source === 'lifetime') return true;
    return !!account.paidThrough && account.paidThrough.start <= at && at < account.paidThrough.end;
}

export function sameExternalReference(left: ExternalReference | undefined, right: ExternalReference | undefined): boolean {
    return !!left && !!right && left.kind === right.kind && left.id === right.id
        && left.provider === right.provider && left.merchantAccount === right.merchantAccount && left.environment === right.environment;
}

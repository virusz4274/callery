import type { ExternalReference, Money } from './providers/contract';
import type { UsageTariffPair } from './usage-tariff';
import { postpaidUsageCovers, type PostpaidUsage } from './postpaid-usage';
import type { ScheduledStorageAddon, StorageAddonTier } from './storage-addon';

export interface ReplacementSubscriptionCheckout {
    sourceContractId: string;
    sourceAuthorization: ExternalReference<'authorization'>;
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
    interval: 'month' | 'lifetime';
    tariffs: UsageTariffPair;
    allowance: { storageBytes: number; transcriptionSeconds: number };
    postpaid: true;
    lifetimeUsageOffer?: ExternalReference<'offer'>;
    replacement?: ReplacementSubscriptionCheckout;
}

export interface LocalBillingAccount {
    version: 1;
    contractId: string;
    source: 'subscription' | 'lifetime';
    state: 'active' | 'ended' | 'review';
    customer: ExternalReference<'customer'>;
    lifetimeUsageOffer?: ExternalReference<'offer'>;
    lifetimeUsageCheckout?: { operationId: string; startedAt: Date; checkout?: ExternalReference<'checkout'>; url?: string; nextCheckAt?: Date; reviewRequired?: true };
    cancelAtPeriodEnd?: boolean;
    reversalReviews?: Record<string, {
        payment: ExternalReference<'payment'>;
        reason: 'pending' | 'paid_service_reversed';
        references?: ExternalReference<'refund' | 'dispute'>[];
    }>;
    reversalPausedAccess?: true;
    offer: ExternalReference<'offer'>;
    terms: Pick<LocalBillingOffer, 'planKey' | 'displayName' | 'catalogVersion' | 'price' | 'interval' | 'postpaid'>;
    paidThrough?: { start: Date; end: Date; payment: ExternalReference<'payment'>; storageAddon?: StorageAddonTier };
    scheduledStorageAddon?: ScheduledStorageAddon;
    initialPayment: ExternalReference<'payment'>;
    activatedAt: Date;
    /** One-time Lifetime ownership begins before the separate usage authorization. */
    usageAnchorAt?: Date;
    tariffs: UsageTariffPair;
    allowance: LocalBillingOffer['allowance'];
}

export function lifetimeUsageCovers(account: LocalBillingAccount, at = new Date(), postpaid?: PostpaidUsage) {
    if (account.source !== 'lifetime') return true;
    return postpaid?.contractId === account.contractId && postpaidUsageCovers(postpaid, at);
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

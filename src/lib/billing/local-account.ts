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
    /** Paid for the first period only. Subsequent renewals use the confirmed paidThrough pack. */
    initialStorageAddon?: StorageAddonTier;
    lifetimeUsageOffer?: ExternalReference<'offer'>;
    replacement?: ReplacementSubscriptionCheckout;
}

interface BillingContract {
    version: 1;
    contractId: string;
    state: 'active' | 'ended' | 'review';
    lifetimeUsageOffer?: ExternalReference<'offer'>;
    lifetimeUsageCheckout?: {
        confirmedStorageBytes: number;
        usage: import('../../../shared/postpaid-terms').UsagePreferences;
        operationId: string; startedAt: Date; checkout?: ExternalReference<'checkout'>; url?: string;
        founderSetupId?: string; nextCheckAt?: Date; reviewRequired?: true;
    };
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
    activatedAt: Date;
    /** One-time Lifetime ownership begins before the separate usage authorization. */
    usageAnchorAt?: Date;
    tariffs: UsageTariffPair;
    allowance: LocalBillingOffer['allowance'];
}

export interface PurchasedBillingAccount extends BillingContract {
    source: 'subscription' | 'lifetime';
    customer: ExternalReference<'customer'>;
    initialPayment: ExternalReference<'payment'>;
    feeWaiver?: never;
}

/** An administrator's grant is independent of any payment or receipt. The customer
 * is bound only after the recipient completes a verified zero-dollar mandate. */
export interface GiftedFounderAccount extends BillingContract {
    source: 'lifetime';
    feeWaiver: { approvedBy: string; approvedAt: Date; reason: string; amountMinor: 20000; publicationId: string };
    lifetimeUsageOffer: ExternalReference<'offer'>;
    customer?: ExternalReference<'customer'>;
    initialPayment?: never;
}

export type LocalBillingAccount = PurchasedBillingAccount | GiftedFounderAccount;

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

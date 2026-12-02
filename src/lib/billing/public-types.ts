import type { UsagePricePresentation } from './usage-presentation';
import type { ProviderPurchaseStatus } from './purchases';

export type PublicPlan = {
    id: string;
    key: string;
    name: string;
    description: string;
    price: number;
    currency: string;
    interval: 'monthly' | 'yearly' | 'lifetime' | 'trial';
    features: string[];
    isPurchasable?: boolean;
    immediateEstimateAvailable?: boolean;
    catalogVersion?: string;
    storageBytes?: number;
    weightedMinutes?: number;
    usagePricing?: UsagePricePresentation;
    overageBilling?: 'metered' | 'postpaid';
};

export type PlanChangeQuote = {
    id: string;
    expiresAt: string;
    effectiveAt: string;
    targetPlanKey: string;
    currency: string;
    targetCatalogVersion?: string;
    usagePricing?: UsagePricePresentation;
    amountDueMinor: number;
    baseCreditMinor: number;
    lines: { description: string; amountMinor: number }[];
    requiresPayment: boolean;
    storageOverageConsent: boolean;
    retainedStorageBytes: number;
    timing?: 'immediate' | 'period_end';
    scheduled?: boolean;
    confirmable?: boolean;
    estimate?: { targetName: string; paidThrough: string; renewalPriceMinor: number };
    targetInterval?: 'month' | 'year';
};

export type ImmediateUpgradeOperation = {
    id: string;
    state: 'quoted' | 'preparing' | 'checkout_ready' | 'payment_pending' | 'applying' | 'needs_review' | 'applied' | 'canceled';
    planName: string;
    grossMinor: number;
    taxMinor: number;
    renewalPriceMinor: number;
    currency: 'USD';
    paidThrough: string;
    quoteExpiresAt: string;
    acceptanceExpiresAt?: string;
    url?: string;
    canCancel: boolean;
};

export type ImmediateUpgradeView = {
    enabled?: boolean;
    operation?: ImmediateUpgradeOperation;
};

export type BillingHistoryInvoice = {
    id: string;
    reference?: string;
    date: string;
    amount: number;
    currency?: string;
    status: 'Paid' | 'Pending' | 'Failed' | 'Refunded' | 'Partially refunded' | 'Disputed' | 'Under review';
};

export type BillingHistoryResponse = {
    invoices: BillingHistoryInvoice[];
    nextPage?: number;
    unavailable?: true;
};

export type UsageStatementDetail = { amountMicros: number } & (
    | { kind: 'wallet_funded'; otherReversedMicros?: number }
    | { kind: 'wallet_refunded' }
    | { kind: 'storage'; periodEnd: string }
    | { kind: 'transcription' | 'transcription_released'; weightedSeconds: number }
);

export type UsageStatementEntry = UsageStatementDetail & { id: string; date: string };

export type UsageStatementResponse = {
    currency: 'USD';
    availableMicros: number;
    reservedMicros: number;
    entries: UsageStatementEntry[];
    nextCursor?: string;
};

export type LifetimeConversionQuote = {
    planKey: string;
    catalogVersion: string;
    name: string;
    priceMinor: number;
    currency: string;
    coverageEnd: string;
    storageBytes: number;
    storageMicros: number;
    usagePricing: UsagePricePresentation;
    overageBilling?: 'metered';
};

export type LifetimeConversionView = {
    quotes: LifetimeConversionQuote[];
    state?: 'paid' | 'payment_review' | 'applied';
    coverageEnd?: string;
    cancelAtPeriodEnd?: boolean;
    purchase?: { operationId: string; status: string; url?: string };
};

export type AutomaticTopUpPreferences = {
    enabled: boolean;
    coverRequestedUsage?: boolean;
    coverStorageUploads?: boolean;
    thresholdMinor: number;
    amountMinor: number;
    dailyCapMinor: number;
    monthlyCapMinor: number;
};

export type AutomaticTopUpStatus = AutomaticTopUpPreferences & {
    authorization?: 'pending' | 'ready' | 'action_required';
    paymentPending?: boolean;
    funding?: { kind: 'transcription' | 'storage_upload'; operationId: string; requiredAvailableMicros: number; expiresAt: string };
};

export type RenewalRecoveryStatus =
    | { state: 'available' | 'pending' | 'paid' | 'declined' | 'unavailable' }
    | { state: 'automatic' | 'cooldown'; at: string }
    | { state: 'ready'; id: string; amountMinor: number; currency: string; startsAt: string; endsAt: string; expiresAt: string };

export type MeteredOverageStatus = {
    enabled: boolean;
    currency: 'USD';
    accruedMicros?: number;
    renewalAt?: string;
    requiresSetup?: true;
    setupPending?: true;
    usageNeedsAttention?: true;
};

export type PostpaidOverageStatus = {
    enabled: boolean;
    requiresSetup?: boolean;
    setupPending?: boolean;
    usageNeedsAttention?: boolean;
    unpaidMinor: number;
    thresholdMinor: number;
    nextChargeMinor: number;
    nextChargeAt?: string;
    baseMinor: number;
    pendingMinor?: number;
    waivedMinor?: number;
    issue?: string;
    retry?: { operationId: string; amountMinor: number };
    actionUrl?: string;
    receipts: {
        operationId: string;
        kind: 'threshold' | 'renewal' | 'final';
        baseMinor: number;
        usageMinor: number;
        previouslyPaidMinor?: number;
        grossMinor: number;
        paidAt: string;
        reversal?: string;
    }[];
};

export type BillingAccountStatus = {
    immediateUpgrade?: ImmediateUpgradeView;
    lifetimeConversion?: true;
    paymentProvider?: 'dodo';
    collection?: 'ready' | 'paused';
    capabilities?: { manualTopUps: boolean; automaticTopUps: boolean; portal: boolean; planChanges: boolean };
    purchase?: Pick<ProviderPurchaseStatus, 'operationId' | 'status'>;
    replacementSubscription?: {
        available: boolean;
        purchase?: Pick<ProviderPurchaseStatus, 'operationId' | 'status'> & { canResume: boolean };
    };
    renewalRecovery?: RenewalRecoveryStatus;
    meteredOverage?: MeteredOverageStatus;
    postpaidOverage?: PostpaidOverageStatus;
    prepaid: { availableMicros: number; reservedMicros: number; autoTopup?: AutomaticTopUpStatus; historyAvailable?: boolean };
    processing?: { ready: boolean; code?: string };
    billingSyncPending?: boolean;
    usageReady?: boolean;
    usagePricing?: UsagePricePresentation;
    scheduledUsagePricing?: { effectiveAt: string; pricing: UsagePricePresentation };
};

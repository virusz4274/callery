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
    url?: string | null;
};

export type ArchivedBillingHistory = {
    invoices: BillingHistoryInvoice[];
    nextCursor?: string;
    unavailable?: true;
};

export type BillingHistoryResponse = {
    invoices: BillingHistoryInvoice[];
    nextPage?: number;
    unavailable?: true;
    archived?: ArchivedBillingHistory;
    archivedTopups?: ArchivedBillingHistory;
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
    migratedWallet?: true;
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

export type BillingAccountStatus = {
    immediateUpgrade?: ImmediateUpgradeView;
    lifetimeConversion?: true;
    collection?: 'ready' | 'paused';
    capabilities?: { manualTopUps: boolean; automaticTopUps: boolean; portal: boolean; planChanges: boolean };
    purchase?: { operationId: string };
    replacementSubscription?: {
        available: boolean;
        purchase?: Pick<ProviderPurchaseStatus, 'operationId' | 'status'> & { canResume: boolean };
    };
    renewalRecovery?: RenewalRecoveryStatus;
    migration?: {
        state: 'ready' | 'pending' | 'paused' | 'expired' | 'review';
        checkoutUntil: string;
        offer: PublicPlan;
        canResume: boolean;
    };
    prepaid: { availableMicros: number; reservedMicros: number; autoTopup?: AutomaticTopUpStatus };
    operation?: { id: string; state: string; targetPlanKey: string; paymentUrl?: string; error?: string; sourcePlanUsable?: boolean };
    scheduledChange?: { id: string; targetPlanKey: string; effectiveAt?: string };
    processing?: { ready: boolean; code?: string };
    billingSyncPending?: boolean;
    usageReady?: boolean;
    automaticTopupIssue?: string;
    usagePricing?: UsagePricePresentation;
    scheduledUsagePricing?: { effectiveAt: string; pricing: UsagePricePresentation };
    fundingHeld?: boolean;
};

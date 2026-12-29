import type { UsagePricePresentation } from './usage-presentation';
import type { ProviderPurchaseStatus } from './purchases';
import type { StorageAddonTier } from './storage-addon';
export type { StorageAddonTier } from './storage-addon';

export type PublicPlan = {
    id: string;
    key: string;
    name: string;
    description: string;
    price: number;
    currency: string;
    interval: 'monthly' | 'lifetime' | 'trial';
    features: string[];
    isPurchasable?: boolean;
    catalogVersion?: string;
    storageBytes?: number;
    storagePacks?: Pick<StorageAddonTier, 'storageBytes' | 'amountMinor'>[];
    storageAddons?: StorageAddonTier[];
    weightedMinutes?: number;
    usagePricing?: UsagePricePresentation;
    overageBilling?: 'postpaid';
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
    | { kind: 'storage'; periodEnd: string }
    | { kind: 'transcription'; weightedSeconds: number; includedSeconds: number }
    | { kind: 'transcription_released'; weightedSeconds: number }
);

export type UsageStatementEntry = UsageStatementDetail & { id: string; date: string };

export type UsageStatementResponse = {
    currency: 'USD';
    outstandingMicros: number;
    reservedMicros: number;
    entries: UsageStatementEntry[];
    nextCursor?: string;
};

export type PostpaidOverageStatus = {
    feeWaived?: boolean;
    storagePreview?: { id: string; currentMicros: number; monthlyMicros: number };
    storageRecoveryDeadline?: string;
    canResumeSetup?: boolean;
    usage: import('../../../shared/postpaid-terms').UsagePreferences;
    monthlyCommittedMinor?: number;
    requiresSetup?: boolean;
    setupPending?: boolean;
    usageNeedsAttention?: boolean;
    unpaidMinor: number;
    thresholdMinor: number;
    nextChargeMinor: number;
    nextChargeAt?: string;
    nextStorageAddonMinor?: number;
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
        storageAddonMinor?: number;
        storageAddonName?: string;
        previouslyPaidMinor?: number;
        grossMinor: number;
        paidAt: string;
        reversal?: string;
    }[];
};

export type StorageAddonsStatus = {
    canManage: boolean;
    canSelect: boolean;
    baseBytes: number;
    effectiveBytes: number;
    tiers: StorageAddonTier[];
    active?: StorageAddonTier;
    scheduled?: { id: string; effectiveAt: string; tier: StorageAddonTier | null };
    renewalAt: string;
};

export type BillingAccountStatus = {
    paymentProvider?: 'dodo';
    collection?: 'ready' | 'paused';
    capabilities?: { portal: boolean };
    purchase?: Pick<ProviderPurchaseStatus, 'operationId' | 'status'>;
    replacementSubscription?: {
        available: boolean;
        purchase?: Pick<ProviderPurchaseStatus, 'operationId' | 'status'> & { canResume: boolean };
    };
    subscription?: { paidThrough?: string; cancelAtPeriodEnd?: boolean };
    postpaidOverage?: PostpaidOverageStatus;
    storageAddons?: StorageAddonsStatus;
    processing?: { ready: boolean; code?: string };
    billingSyncPending?: boolean;
    usageReady?: boolean;
    usagePricing?: UsagePricePresentation;
};

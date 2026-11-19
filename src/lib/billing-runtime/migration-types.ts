import type { LocalBillingOffer } from '@/lib/billing/local-account';
import type { ExternalReference, ProviderScope } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';

export const RETIRED_STRIPE_FIELDS = [
    'stripeCustomerId', 'stripeCustomerGeneration', 'stripeSubscriptionId', 'stripeSubscriptionStatus', 'stripePriceId',
    'stripeMetering', 'stripeCurrentPeriodStart', 'stripeCurrentPeriodEnd', 'stripeBasePeriodStart', 'stripeBasePeriodEnd', 'stripeSyncedAt',
    'billingPaidBasePeriod', 'billingUsageCatalogVersion', 'billingUsageTariffs', 'billingSchedule', 'billingUsagePriceRollout',
    'stripePaymentIssues', 'automaticTopup', 'billingOperation', 'billingLastAppliedOperationId', 'pendingCheckout', 'usageBillingBootstrap',
] as const;

type StripeFields = (typeof RETIRED_STRIPE_FIELDS)[number] | 'billingEntitlement' | 'billingCatalogVersion';
export type RetiredStripeBilling = Pick<User, Exclude<StripeFields, 'pendingCheckout' | 'billingOperation' | 'usageBillingBootstrap'>> & {
    pendingCheckout?: Pick<NonNullable<User['pendingCheckout']>, 'attemptId' | 'sessionId' | 'planKey' | 'priceId' | 'phase' | 'createdAt' | 'expiresAt'>;
    billingOperation?: Omit<NonNullable<User['billingOperation']>, 'paymentUrl' | 'error'>;
    usageBillingBootstrap?: Omit<NonNullable<User['usageBillingBootstrap']>, 'lastErrorCode'>;
    lifetimePurchase?: User['lifetimePurchase'];
    lifetimeUsageSetup?: Pick<NonNullable<User['lifetimeUsageSetup']>, 'checkoutSessionId' | 'subscriptionId' | 'generation' | 'priceIds'>;
    overageConsent: boolean;
};

export interface StripeLifetimePaymentEvidence {
    payment: ExternalReference<'payment'>;
    chargeId: string;
    amountMinor: number;
    currency: 'USD';
    invoice?: { id: string; conversionOperationId: string };
}

export interface BillingMigrationWalletRetirement {
    version: 1;
    reviewId: string;
    sourceCheckpointId: string;
    sourceScope: ProviderScope & { provider: 'stripe' };
    sourceCustomerId: string;
    sourceSubscriptionId: string;
    sourceCustomerGeneration: number;
    armedAt: Date;
    proposedCutoverAt: Date;
    openingMicros: number;
    grants: { id: string; openingMinor: number }[];
}

export interface BillingMigrationActiveCutover {
    version: 1;
    id: string;
    reviewId: string;
    sourceCheckpointId: string;
    sourceScope: ProviderScope & { provider: 'stripe' };
    sourceCustomerId: string;
    sourceSubscriptionId: string;
    sourceCustomerGeneration: number;
    paidInvoiceId: string;
    paidThrough: Date;
    stagedAt: Date;
}

interface MigrationAuthorization {
    version: 1;
    authorizationId: string;
    reviewId: string;
    sourceCheckpointId: string;
    sourceClearanceFingerprint: string;
    sourceScope: ProviderScope;
    proposedCutoverAt: Date;
    authorizedAt: Date;
    walletRetirementReviewId?: string;
    activeCutoverId?: string;
    destinationOffer: Omit<LocalBillingOffer, 'migration'>;
}

export type BillingMigration = MigrationAuthorization & ({ state: 'authorized'; checkoutUntil: Date } | {
    state: 'applied';
    appliedAt: Date;
    destinationContractId: string;
    retiredStripe: RetiredStripeBilling;
} & ({ sourceKind?: 'subscription'; checkoutUntil: Date; destinationPayment: ExternalReference<'payment'> } | {
    sourceKind: 'lifetime';
    destinationCustomer: ExternalReference<'customer'>;
    sourceLifetimePayment: StripeLifetimePaymentEvidence;
    destinationPayment?: never;
    checkoutUntil?: never;
}));

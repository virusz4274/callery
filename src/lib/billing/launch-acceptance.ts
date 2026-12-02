import { z } from 'zod';
import { PaymentProviderError, type ProviderScope } from './providers/contract';

const Scope = z.object({ provider: z.string(), merchantAccount: z.string(), environment: z.enum(['test', 'live']) }).strict();
const Binding = z.object({ offerVersion: z.string().min(1), productId: z.string().min(1) }).strict();
const Features = z.object({
    manualWalletProductId: z.string().min(1).nullable(),
    automaticTopupProductId: z.string().min(1).nullable(),
    lifetimeUsageProductId: z.string().min(1).optional(),
    customerPortal: z.boolean(),
    scheduledPlanChanges: z.boolean(),
    operatorWalletRefunds: z.boolean().optional(),
}).strict();
export type LocalLaunchFeatures = z.infer<typeof Features>;

export const LOCAL_LAUNCH_CHECKS = [
    'initialPayments', 'renewals', 'manualWallet', 'automaticWallet', 'webhookDelivery',
    'paidPlanChanges', 'refundsAndDisputes', 'usageSettlement', 'concurrency', 'recoveryAndErasure',
    'providerIsolation', 'rollback',
] as const;

export const METERED_LAUNCH_CHECKS = [
    'initialPayments', 'renewals', 'lifetimeUsageSetup', 'lifetimeZeroUsageRenewal', 'webhookDelivery',
    'meteredUsageDelivery', 'refundsAndDisputes', 'concurrency', 'recoveryAndErasure', 'providerIsolation', 'rollback',
] as const;

export const POSTPAID_LAUNCH_CHECKS = [
    'initialPayments', 'lifetimeUsageSetup', 'thresholdCharges', 'combinedRenewals', 'paymentRecovery',
    'webhookDelivery', 'refundsAndDisputes', 'concurrency', 'recoveryAndErasure', 'providerIsolation', 'rollback',
] as const;

const reviewFields = {
    schemaVersion: z.literal(1),
    scope: Scope,
    appOrigin: z.url(),
    paymentBrandId: z.string().min(1),
    publicationId: z.string().min(1),
    bindings: z.array(Binding).min(1),
    reviewedAt: z.iso.datetime({ offset: true }),
    validUntil: z.iso.datetime({ offset: true }),
    features: Features.optional(),
    evidenceReference: z.string().trim().min(1).max(200).optional(),
};
const Review = z.discriminatedUnion('engine', [
    z.object({ ...reviewFields, engine: z.literal('local_prepaid'), checks: z.record(z.enum(LOCAL_LAUNCH_CHECKS), z.literal(true)) }).strict(),
    z.object({ ...reviewFields, engine: z.literal('dodo_metered'), checks: z.record(z.enum(METERED_LAUNCH_CHECKS), z.literal(true)) }).strict(),
    z.object({ ...reviewFields, engine: z.literal('dodo_postpaid'), checks: z.record(z.enum(POSTPAID_LAUNCH_CHECKS), z.literal(true)) }).strict(),
]);

export interface LocalLaunchTarget {
    engine?: 'local_prepaid' | 'dodo_metered' | 'dodo_postpaid';
    scope: ProviderScope;
    appOrigin: string;
    paymentBrandId: string;
    publicationId: string;
    bindings: z.infer<typeof Binding>[];
    features?: LocalLaunchFeatures;
}

type RefundLaunchTarget = Pick<LocalLaunchTarget, 'scope' | 'appOrigin' | 'paymentBrandId'>;

export function assertLocalWalletRefundsAccepted(input: unknown, target: RefundLaunchTarget, now = new Date()) {
    const parsed = Review.safeParse(input);
    const accepted = parsed.success && parsed.data;
    const time = now.valueOf();
    if (!accepted || !Number.isFinite(time) || target.scope.environment !== 'live'
        || accepted.scope.provider !== target.scope.provider || accepted.scope.merchantAccount !== target.scope.merchantAccount
        || accepted.scope.environment !== target.scope.environment || accepted.appOrigin !== target.appOrigin
        || accepted.paymentBrandId !== target.paymentBrandId || !accepted.evidenceReference || !accepted.features?.operatorWalletRefunds
        || Date.parse(accepted.reviewedAt) > time || Date.parse(accepted.validUntil) <= time) {
        throw new PaymentProviderError('unsupported', 'Live wallet refunds require current operator acceptance for this payment account and brand.');
    }
    // Historical deposits use the original receipt even after publication or collection settings have changed.
    return { validUntil: accepted.validUntil };
}

export function assertLocalLaunchAccepted(input: unknown, target: LocalLaunchTarget, now = new Date()) {
    const parsed = Review.safeParse(input);
    const accepted = parsed.success && parsed.data;
    const time = now.valueOf();
    if (!accepted || !Number.isFinite(time) || accepted.scope.provider !== target.scope.provider
        || accepted.engine !== (target.engine ?? 'local_prepaid')
        || accepted.scope.merchantAccount !== target.scope.merchantAccount || accepted.scope.environment !== target.scope.environment
        || accepted.appOrigin !== target.appOrigin || accepted.paymentBrandId !== target.paymentBrandId
        || accepted.publicationId !== target.publicationId
        || Date.parse(accepted.reviewedAt) > time || Date.parse(accepted.validUntil) <= time) {
        throw rejected();
    }
    const matches = new Map(accepted.bindings.map(binding => [binding.offerVersion, binding.productId]));
    if (matches.size !== accepted.bindings.length || matches.size !== target.bindings.length
        || new Set(accepted.bindings.map(binding => binding.productId)).size !== matches.size
        || new Set(target.bindings.map(binding => binding.offerVersion)).size !== target.bindings.length
        || target.bindings.some(binding => matches.get(binding.offerVersion) !== binding.productId)) throw rejected();
    if (target.features && (!accepted.evidenceReference || !accepted.features
        || accepted.features.manualWalletProductId !== target.features.manualWalletProductId
        || accepted.features.automaticTopupProductId !== target.features.automaticTopupProductId
        || accepted.features.lifetimeUsageProductId !== target.features.lifetimeUsageProductId
        || accepted.features.customerPortal !== target.features.customerPortal
        || accepted.features.scheduledPlanChanges !== target.features.scheduledPlanChanges)) throw rejected();
    return { reviewedAt: accepted.reviewedAt, validUntil: accepted.validUntil, evidenceReference: accepted.evidenceReference };
}

function rejected() {
    return new PaymentProviderError('unsupported', 'Live local billing requires current verified acceptance for the exact merchant, environment, brand and complete offer catalog.');
}

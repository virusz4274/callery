import { z } from 'zod';
import { PaymentProviderError, type ProviderScope } from './providers/contract';

const Scope = z.object({ provider: z.string(), merchantAccount: z.string(), environment: z.enum(['test', 'live']) }).strict();
const Binding = z.object({ offerVersion: z.string().min(1), productId: z.string().min(1) }).strict();
const Features = z.strictObject({
    customerPortal: z.boolean(),
    lifetimeUsageProductId: z.string().min(1).optional(),
    storageAddonRenewals: z.literal(true).optional(),
});
export type LocalLaunchFeatures = z.infer<typeof Features>;

export const POSTPAID_LAUNCH_CHECKS = [
    'initialPayments', 'lifetimeUsageSetup', 'thresholdCharges', 'combinedRenewals', 'paymentRecovery',
    'webhookDelivery', 'refundsAndDisputes', 'concurrency', 'recoveryAndErasure', 'providerIsolation', 'rollback',
] as const;

const Review = z.strictObject({
    schemaVersion: z.literal(1), engine: z.literal('dodo_postpaid'),
    scope: Scope, appOrigin: z.url(), paymentBrandId: z.string().min(1),
    publicationId: z.string().min(1), bindings: z.array(Binding).min(1),
    reviewedAt: z.iso.datetime({ offset: true }), validUntil: z.iso.datetime({ offset: true }),
    features: Features, evidenceReference: z.string().trim().min(1).max(200),
    checks: z.record(z.enum(POSTPAID_LAUNCH_CHECKS), z.literal(true)),
});

export interface LocalLaunchTarget {
    scope: ProviderScope;
    appOrigin: string;
    paymentBrandId: string;
    publicationId: string;
    bindings: z.infer<typeof Binding>[];
    features: LocalLaunchFeatures;
}

export function assertLocalLaunchAccepted(input: unknown, target: LocalLaunchTarget, now = new Date()) {
    const parsed = Review.safeParse(input);
    const accepted = parsed.success && parsed.data;
    const time = now.valueOf();
    if (!accepted || !Number.isFinite(time) || accepted.scope.provider !== target.scope.provider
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
    if (accepted.features.lifetimeUsageProductId !== target.features.lifetimeUsageProductId
        || accepted.features.customerPortal !== target.features.customerPortal
        || accepted.features.storageAddonRenewals !== target.features.storageAddonRenewals) throw rejected();
    return { reviewedAt: accepted.reviewedAt, validUntil: accepted.validUntil, evidenceReference: accepted.evidenceReference };
}

function rejected() {
    return new PaymentProviderError('unsupported', 'Live local billing requires current verified acceptance for the exact merchant, environment, brand and complete offer catalog.');
}

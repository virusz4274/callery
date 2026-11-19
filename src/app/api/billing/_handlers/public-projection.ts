import type { AutomaticTopUpPreferences, PlanChangeQuote } from '@/lib/billing/public-types';
import type { BillingOperationSummary } from '@/lib/stripe/billing-types';

export function publicPlanChangeQuote(quote: PlanChangeQuote): PlanChangeQuote {
    return {
        id: quote.id,
        expiresAt: quote.expiresAt,
        effectiveAt: quote.effectiveAt,
        targetPlanKey: quote.targetPlanKey,
        targetCatalogVersion: quote.targetCatalogVersion,
        currency: quote.currency,
        amountDueMinor: quote.amountDueMinor,
        baseCreditMinor: quote.baseCreditMinor,
        lines: quote.lines.map(({ description, amountMinor }) => ({ description, amountMinor })),
        requiresPayment: quote.requiresPayment,
        storageOverageConsent: quote.storageOverageConsent,
        retainedStorageBytes: quote.retainedStorageBytes,
        usagePricing: quote.usagePricing,
        timing: quote.timing,
        scheduled: quote.scheduled,
    };
}

export function publicBillingOperation(operation: BillingOperationSummary | undefined) {
    if (!operation) return undefined;
    return {
        id: operation.id,
        state: operation.state,
        kind: operation.kind,
        targetPlanKey: operation.targetPlanKey,
        amountDueMinor: operation.amountDueMinor,
        currency: operation.currency,
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
        paymentUrl: operation.paymentUrl,
        error: operation.error,
        sourcePlanUsable: operation.sourcePlanUsable,
        timing: operation.timing,
        effectiveAt: operation.effectiveAt,
        scheduled: operation.scheduled,
    };
}

export function publicAutomaticTopUp(settings: AutomaticTopUpPreferences | undefined): AutomaticTopUpPreferences | undefined {
    if (!settings) return undefined;
    const { enabled, thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor } = settings;
    return { enabled, thresholdMinor, amountMinor, dailyCapMinor, monthlyCapMinor };
}

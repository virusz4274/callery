import { NextRequest, NextResponse } from 'next/server';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { getMongoDb } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { processingAvailability } from '@/lib/processing-availability';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { usagePricePresentation as localUsagePricing } from '@/lib/billing/usage-presentation';
import { localUsageTariffPresentation, type LocalUsagePeriod } from '@/lib/billing/local-usage';
import type { User } from '@/lib/db/types';
import type { Db } from 'mongodb';
import { canScheduleAtRenewal } from '@/lib/billing/renewal-boundary';
import { isPendingLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';
import { lifetimeUsageCovers, localServiceCovers } from '@/lib/billing/local-account';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { automaticTopupStatus } from '@/lib/billing/automatic-topup';
import { dodoRenewalRetryEnabled, publicRenewalRecovery } from '@/lib/billing-runtime/renewal-recovery';
import { readImmediateUpgrade } from '@/lib/billing-runtime/immediate-upgrade';
import { paidImmediateUpgradeEnabled, projectImmediateUpgrade } from './dodo-plan-change';
import { readReplacementSubscription } from '@/lib/billing-runtime/replacement-subscription';
import { dodoPaymentConnection } from '@/lib/billing-runtime/dodo-payment-provider';
import type { MeteredOverageStatus } from '@/lib/billing/public-types';

async function meteredUsageEstimate(db: Db, user: User, contractId: string, window: { start: Date; end: Date } | undefined) {
    if (!window) return 0;
    const archived = await db.collection<{ data: LocalUsagePeriod }>('billing_financial_archive').find({
        authSubject: user.authSubject, kind: 'local-period', 'data.contractId': contractId, 'data.billingMode': 'metered',
        'data.start': { $lt: window.end }, 'data.end': { $gt: window.start },
    }, { projection: { _id: 0, 'data.id': 1, 'data.storage.grossEarnedMicros': 1, 'data.transcription.grossEarnedMicros': 1 } }).toArray();
    const byPeriod = new Map(archived.map(({ data }) => [data.id, data.storage.grossEarnedMicros + data.transcription.grossEarnedMicros]));
    for (const period of Object.values(user.billingAccount?.localUsage?.periods ?? {})) {
        if (period.billingMode === 'metered' && period.contractId === contractId && period.end > window.start && period.start < window.end) {
            byPeriod.set(period.id, period.storage.grossEarnedMicros + period.transcription.grossEarnedMicros);
        }
    }
    return Array.from(byPeriod.values()).reduce((sum, amount) => sum + amount, 0);
}

async function meteredOverageStatus(db: Db, user: User, local: NonNullable<User['localBilling']>, paidAccess: boolean): Promise<MeteredOverageStatus> {
    const lifetime = local.source === 'lifetime';
    const usage = local.lifetimeUsage;
    const covered = lifetimeUsageCovers(local);
    const requiresSetup = lifetime && !usage;
    const window = lifetime ? (usage && { start: usage.currentPeriodStart, end: usage.currentPeriodEnd }) : local.paidThrough;
    const renewal = lifetime
        ? (covered && !usage?.cancelAtPeriodEnd ? usage?.currentPeriodEnd : undefined)
        : (!local.cancelAtPeriodEnd ? local.paidThrough?.end : undefined);
    return {
        enabled: covered && user.billingSettings.allowOverage,
        currency: 'USD',
        accruedMicros: await meteredUsageEstimate(db, user, local.contractId, window).catch(() => undefined),
        renewalAt: paidAccess && renewal ? renewal.toISOString() : undefined,
        ...(requiresSetup ? { requiresSetup: true } : {}),
        ...(requiresSetup && local.lifetimeUsageCheckout ? { setupPending: true } : {}),
        ...(lifetime && usage && !covered ? { usageNeedsAttention: true } : {}),
    };
}

export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        const db = await getMongoDb();
        const processing = await processingAvailability(db);
        const local = user.localBilling;
        const metered = Boolean(local?.terms.usageMeters);
        const paidAccess = Boolean(local && localServiceCovers(local));
        const canUsePaidUsage = paidAccess && !user.billingRecovery?.purgingAt
            && !hasBlockingBillingReview(user.billingReview);
        const usageReady = canUsePaidUsage && !user.billingRecovery;
        const canFundUsage = canUsePaidUsage && !metered;
        const meteredOverage = metered && local ? await meteredOverageStatus(db, user, local, paidAccess) : undefined;
        const runtime = await loadConfiguredDodoRuntime(db).then(configured => {
            assertConfiguredDodoScope(configured, local?.customer);
            return configured;
        }).catch(() => null);
        const connection = local && runtime ? dodoPaymentConnection(runtime, local.customer) : null;
        const replacement = local ? await readReplacementSubscription(db, user, runtime) : undefined;
        const replacementPurchase = replacement?.purchase;
        const operation = replacementPurchase ?? (metered ? undefined : await findActiveProviderPurchase(user.authSubject, local ? 'wallet' : 'base', db));
        const tariff = local && localUsageTariffPresentation(local, user.billingAccount);
        const tier = local?.source === 'lifetime' ? 'lifetime' : 'recurring';
        const collectionReady = local ? Boolean(connection?.collectionEnabled)
            : user.billingEntitlement?.source === 'trial' && runtime?.collectionStatus === 'ready';
        return NextResponse.json({
            processing, paymentProvider: 'dodo',
            collection: collectionReady ? 'ready' : 'paused',
            ...((local?.customer.provider === 'dodo' && local.customer.environment === 'test'
                && (local.source === 'subscription' || local.lifetimeConversion)) ? { lifetimeConversion: true } : {}),
            ...(replacement ? { replacementSubscription: {
                available: replacement.available,
                ...(replacementPurchase ? { purchase: { operationId: replacementPurchase.operationId, status: replacementPurchase.status,
                    canResume: Boolean(replacementPurchase.url) } } : {}),
            } } : {}),
            ...(local?.source === 'subscription' && local.customer.provider === 'dodo' && local.customer.environment === 'test'
                ? { immediateUpgrade: projectImmediateUpgrade(readImmediateUpgrade(user), paidImmediateUpgradeEnabled(runtime)) } : {}),
            purchase: operation ? { operationId: operation.operationId, status: operation.status } : undefined,
            billingSyncPending: !local && Boolean(operation),
            usageReady,
            prepaid: {
                ...getPrepaidState(user), autoTopup: metered ? undefined : automaticTopupStatus(user.localAutomaticTopup),
                historyAvailable: Boolean(user.billingAccount?.prepaidFundedMicros),
            },
            meteredOverage,
            usagePricing: tariff ? localUsagePricing(tier, tariff.tariffs) : undefined,
            scheduledUsagePricing: tariff?.upcoming ? {
                effectiveAt: tariff.upcoming.effectiveAt.toISOString(), pricing: localUsagePricing(tier, tariff.upcoming.tariffs),
            } : undefined,
            capabilities: {
                manualTopUps: canFundUsage && Boolean(connection?.manualWalletOffer),
                automaticTopUps: canFundUsage && user.billingSettings.allowOverage && Boolean(connection?.automaticTopupOffer),
                portal: Boolean(connection?.adapter.customerPortal),
                planChanges: Boolean(!metered && runtime?.planChangesEnabled && local && (local.terms.interval === 'month' || runtime.scope.environment === 'test')
                    && usageReady && canScheduleAtRenewal(local) && !isPendingLocalPlanChange(local.planChange)),
            },
            renewalRecovery: publicRenewalRecovery(user, Boolean(runtime?.collectionEnabled && dodoRenewalRetryEnabled(runtime.scope.environment))),
            subscription: local?.subscription ? { paidThrough: local.paidThrough?.end, cancelAtPeriodEnd: local.cancelAtPeriodEnd } : undefined,
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}

import { NextRequest, NextResponse } from 'next/server';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { getMongoDb } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { processingAvailability } from '@/lib/processing-availability';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { usagePricePresentation as localUsagePricing } from '@/lib/billing/usage-presentation';
import { localUsageTariffPresentation } from '@/lib/billing/local-usage';
import { canScheduleAtRenewal } from '@/lib/billing/renewal-boundary';
import { isPendingLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';
import { localServiceCovers } from '@/lib/billing/local-account';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { automaticTopupStatus } from '@/lib/billing/automatic-topup';
import { dodoRenewalRetryEnabled, publicRenewalRecovery } from '@/lib/billing-runtime/renewal-recovery';
import { readImmediateUpgrade } from '@/lib/billing-runtime/immediate-upgrade';
import { paidImmediateUpgradeEnabled, projectImmediateUpgrade } from './dodo-plan-change';
import { readReplacementSubscription } from '@/lib/billing-runtime/replacement-subscription';
import { dodoPaymentConnection } from '@/lib/billing-runtime/dodo-payment-provider';

export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        const db = await getMongoDb();
        const processing = await processingAvailability(db);
        const local = user.localBilling;
        const paidAccess = Boolean(local && localServiceCovers(local));
        const canFundUsage = paidAccess && !user.billingRecovery?.purgingAt
            && !hasBlockingBillingReview(user.billingReview);
        const usageReady = canFundUsage && !user.billingRecovery;
        const runtime = await loadConfiguredDodoRuntime(db).then(configured => {
            assertConfiguredDodoScope(configured, local?.customer);
            return configured;
        }).catch(() => null);
        const connection = local && runtime ? dodoPaymentConnection(runtime, local.customer) : null;
        const replacement = local ? await readReplacementSubscription(db, user, runtime) : undefined;
        const replacementPurchase = replacement?.purchase;
        const operation = replacementPurchase ?? await findActiveProviderPurchase(user.authSubject, local ? 'wallet' : 'base', db);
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
            prepaid: { ...getPrepaidState(user), autoTopup: automaticTopupStatus(user.localAutomaticTopup) },
            usagePricing: tariff ? localUsagePricing(tier, tariff.tariffs) : undefined,
            scheduledUsagePricing: tariff?.upcoming ? {
                effectiveAt: tariff.upcoming.effectiveAt.toISOString(), pricing: localUsagePricing(tier, tariff.upcoming.tariffs),
            } : undefined,
            capabilities: {
                manualTopUps: canFundUsage && Boolean(connection?.manualWalletOffer),
                automaticTopUps: canFundUsage && user.billingSettings.allowOverage && Boolean(connection?.automaticTopupOffer),
                portal: Boolean(connection?.adapter.customerPortal),
                planChanges: Boolean(runtime?.planChangesEnabled && local && (local.terms.interval === 'month' || runtime.scope.environment === 'test')
                    && usageReady && canScheduleAtRenewal(local) && !isPendingLocalPlanChange(local.planChange)),
            },
            renewalRecovery: publicRenewalRecovery(user, Boolean(runtime?.collectionEnabled && dodoRenewalRetryEnabled(runtime.scope.environment))),
            subscription: local?.subscription ? { paidThrough: local.paidThrough?.end, cancelAtPeriodEnd: local.cancelAtPeriodEnd } : undefined,
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}

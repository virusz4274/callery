import { NextRequest, NextResponse } from 'next/server';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { getMongoDb } from '@/lib/mongodb';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { processingAvailability } from '@/lib/processing-availability';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { usagePricePresentation as localUsagePricing } from '@/lib/billing/usage-presentation';
import { localUsageTariffPresentation } from '@/lib/billing/local-usage';
import { canScheduleAtRenewal } from '@/lib/billing/renewal-boundary';
import { checkoutProviderForAccount, newAccountCheckoutProvider, requireLegacyStripeAccount } from '@/lib/billing-runtime/provider-selection';
import { isPendingLocalPlanChange } from '@/lib/billing-runtime/scheduled-plan-change';
import { readMigrationCheckoutStatus } from '@/lib/billing-runtime/migration-checkout-status';
import { localServiceCovers } from '@/lib/billing/local-account';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { automaticTopupStatus } from '@/lib/billing/automatic-topup';
import { dodoRenewalRetryEnabled, publicRenewalRecovery } from '@/lib/billing-runtime/renewal-recovery';
import { readImmediateUpgrade } from '@/lib/billing-runtime/immediate-upgrade';
import { paidImmediateUpgradeEnabled, projectImmediateUpgrade } from './dodo-plan-change';
import { readReplacementSubscription } from '@/lib/billing-runtime/replacement-subscription';
import { dodoPaymentConnection } from '@/lib/billing-runtime/dodo-payment-provider';
import { resolveLocalPaymentConnection } from '@/lib/billing-runtime/local-payment-connection';
import { registeredLocalPaymentProviders } from '@/lib/billing-runtime/local-payment-providers';

async function getBillingStatus(req: NextRequest, legacy: boolean) {
    try {
        const user = await requireBillingUser(req, false);
        const db = await getMongoDb();
        const processing = await processingAvailability(db);
        if (user.billingProviderSelection || user.localBilling || (!legacy && checkoutProviderForAccount(user) !== 'stripe')) {
            if (legacy) requireLegacyStripeAccount(user);
            const local = user.localBilling;
            const destination = user.billingMigration?.state === 'authorized' ? user.billingMigration.destinationOffer.offer : undefined;
            const paidAccess = Boolean(local && localServiceCovers(local));
            const canFundUsage = paidAccess && !user.billingRecovery?.purgingAt
                && !hasBlockingBillingReview(user.billingReview) && !hasBlockingFinancialReview(user.billingAccount);
            const usageReady = canFundUsage && !user.billingRecovery;
            const provider = local?.customer.provider ?? destination?.provider ?? user.billingProviderSelection ?? checkoutProviderForAccount(user);
            const runtime = provider === 'dodo' ? await loadConfiguredDodoRuntime(db).then(configured => {
                assertConfiguredDodoScope(configured, local?.customer ?? destination);
                if (user.billingProviderSelection && user.billingProviderSelection !== configured.scope.provider) return null;
                return configured;
            }).catch(() => null) : null;
            const connection = local && (!user.billingProviderSelection || user.billingProviderSelection === provider)
                ? provider === 'dodo' ? runtime && dodoPaymentConnection(runtime, local.customer)
                    : await resolveLocalPaymentConnection(db, local.customer).catch(() => null)
                : null;
            const handoff = destination ? await readMigrationCheckoutStatus(db, user, runtime) : undefined;
            const replacement = local ? await readReplacementSubscription(db, user, runtime) : undefined;
            const replacementPurchase = replacement?.purchase;
            const operation = handoff ? handoff.purchase
                : replacementPurchase ?? await findActiveProviderPurchase(user.authSubject, local ? 'wallet' : 'base', db);
            const tariff = local && localUsageTariffPresentation(local, user.billingAccount);
            const tier = local?.source === 'lifetime' ? 'lifetime' : 'recurring';
            let collectionReady = false;
            if (local) collectionReady = Boolean(connection?.collectionEnabled);
            else if (handoff) collectionReady = handoff.migration.state === 'ready';
            else if (newAccountCheckoutProvider(user.authSubject) === provider) {
                const configured = provider === 'dodo' ? runtime : await registeredLocalPaymentProviders.get(provider)?.()
                    .then(registration => registration.loadWorker(db)).catch(() => null);
                collectionReady = configured?.collectionStatus === 'ready';
            }
            return NextResponse.json({
                processing,
                collection: collectionReady ? 'ready' : 'paused',
                ...((local?.customer.provider === 'dodo' && local.customer.environment === 'test'
                    && (local.source === 'subscription' || local.lifetimeConversion)) ? { lifetimeConversion: true } : {}),
                ...(handoff ? { migration: handoff.migration } : {}),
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
        }
        const { readLegacyStripeBillingStatus } = await import('./stripe-billing-status');
        return await readLegacyStripeBillingStatus(db, user, processing, legacy);
    } catch (error) { return billingErrorResponse(error); }
}

export const GET = (req: NextRequest) => getBillingStatus(req, false);
export const legacyGET = (req: NextRequest) => getBillingStatus(req, true);

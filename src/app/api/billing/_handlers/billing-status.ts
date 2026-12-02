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
import { lifetimeUsageCovers, localServiceCovers, sameExternalReference } from '@/lib/billing/local-account';
import { MICROS_PER_CENT } from '@/lib/billing/catalog';
import { POSTPAID_THRESHOLD_MINOR, postpaidUsageCovers, samePostpaidCycle } from '@/lib/billing/postpaid-usage';
import type { PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { automaticTopupStatus } from '@/lib/billing/automatic-topup';
import { dodoRenewalRetryEnabled, publicRenewalRecovery } from '@/lib/billing-runtime/renewal-recovery';
import { readImmediateUpgrade } from '@/lib/billing-runtime/immediate-upgrade';
import { paidImmediateUpgradeEnabled, projectImmediateUpgrade } from './dodo-plan-change';
import { readReplacementSubscription } from '@/lib/billing-runtime/replacement-subscription';
import { dodoPaymentConnection } from '@/lib/billing-runtime/dodo-payment-provider';
import type { MeteredOverageStatus, PostpaidOverageStatus } from '@/lib/billing/public-types';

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

async function postpaidOverageStatus(user: User, local: NonNullable<User['localBilling']>, adapter?: PaymentProviderAdapter): Promise<PostpaidOverageStatus> {
    const state = user.billingAccount?.postpaidUsage, pending = state?.pending;
    const requiresSetup = local.source === 'lifetime' && !state && !local.lifetimeUsageCheckout?.reviewRequired;
    const baseMinor = local.source === 'subscription' && !local.cancelAtPeriodEnd ? local.terms.price.amountMinor : 0;
    const unpaidMinor = Math.floor((state?.outstandingMicros ?? 0) / MICROS_PER_CENT);
    const receipts = Object.values(state?.receipts ?? {}).sort((a, b) => +b.paidAt - +a.paidAt);
    let actionUrl: string | undefined;
    if (pending?.payment && adapter && state?.issue === 'payment_failed') {
        const payment = await adapter.retrievePayment(pending.payment).catch(() => undefined);
        if (payment && sameExternalReference(payment.payment, pending.payment) && sameExternalReference(payment.customer, state.customer)
            && sameExternalReference(payment.authorization, state.authorization) && payment.postpaidCorrelation?.purpose === 'charge'
            && payment.postpaidCorrelation.operationId === pending.operationId && payment.reversals === 'none'
            && payment.total.currency === 'USD' && payment.netMinor === pending.amountMinor && Number.isSafeInteger(payment.taxMinor)
            && payment.taxMinor! >= 0 && payment.total.amountMinor === pending.amountMinor + payment.taxMinor!
            && ['failed', 'canceled', 'action_required'].includes(payment.status)) actionUrl = payment.customerActionUrl;
    }
    return {
        enabled: Boolean(state && !state.closedAt && user.billingSettings.allowOverage),
        ...(requiresSetup ? { requiresSetup: true } : {}),
        ...(local.lifetimeUsageCheckout && !local.lifetimeUsageCheckout.reviewRequired ? { setupPending: true } : {}),
        ...(state?.issue || local.lifetimeUsageCheckout?.reviewRequired || (state && !postpaidUsageCovers(state) && !state.closedAt)
            ? { usageNeedsAttention: true } : {}),
        ...(state?.issue ? { issue: state.issue } : local.lifetimeUsageCheckout?.reviewRequired ? { issue: 'payment_unverified' } : {}),
        unpaidMinor, thresholdMinor: POSTPAID_THRESHOLD_MINOR, baseMinor,
        nextChargeMinor: pending?.kind === 'renewal' ? pending.amountMinor : baseMinor + unpaidMinor,
        ...(state && !state.closedAt ? { nextChargeAt: state.cycle.end.toISOString() } : {}),
        ...(pending ? { pendingMinor: pending.amountMinor } : {}),
        ...(state?.finalWriteOff ? { waivedMinor: Math.floor(state.finalWriteOff.micros / MICROS_PER_CENT) } : {}),
        ...(pending?.retryable && state?.issue === 'payment_failed' ? { retry: { operationId: pending.operationId, amountMinor: pending.amountMinor } } : {}),
        ...(actionUrl ? { actionUrl } : {}),
        receipts: receipts.slice(0, 16).map(receipt => ({ operationId: receipt.operationId, kind: receipt.kind,
            baseMinor: receipt.baseMinor, usageMinor: receipt.usageMinor, grossMinor: receipt.grossMinor, paidAt: receipt.paidAt.toISOString(),
            ...(receipt.kind === 'renewal' ? { previouslyPaidMinor: receipts.reduce((total, other) => total + (other.kind === 'threshold'
                && !other.reversal && samePostpaidCycle(receipt.cycle, other.cycle) ? other.usageMinor : 0), 0) } : {}),
            ...(receipt.reversal ? { reversal: receipt.reversal } : {}),
        })),
    };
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
        const metered = Boolean(local?.terms.usageMeters), postpaid = Boolean(local?.terms.postpaid);
        const paidAccess = Boolean(local && localServiceCovers(local));
        const canUsePaidUsage = paidAccess && !user.billingRecovery?.purgingAt
            && !hasBlockingBillingReview(user.billingReview);
        const usageReady = canUsePaidUsage && !user.billingRecovery && (!local || lifetimeUsageCovers(local, new Date(), user.billingAccount?.postpaidUsage));
        const canFundUsage = canUsePaidUsage && !metered && !postpaid;
        const meteredOverage = metered && local ? await meteredOverageStatus(db, user, local, paidAccess) : undefined;
        const runtime = await loadConfiguredDodoRuntime(db).then(configured => {
            assertConfiguredDodoScope(configured, local?.customer);
            return configured;
        }).catch(() => null);
        const connection = local && runtime ? dodoPaymentConnection(runtime, local.customer) : null;
        const postpaidOverage = postpaid && local ? await postpaidOverageStatus(user, local, connection?.adapter) : undefined;
        const replacement = local && !postpaid ? await readReplacementSubscription(db, user, runtime) : undefined;
        const replacementPurchase = replacement?.purchase;
        const operation = replacementPurchase ?? (metered || postpaid ? undefined : await findActiveProviderPurchase(user.authSubject, local ? 'wallet' : 'base', db));
        const tariff = local && localUsageTariffPresentation(local, user.billingAccount);
        const tier = local?.source === 'lifetime' ? 'lifetime' : 'recurring';
        const collectionReady = local ? Boolean(connection?.collectionEnabled)
            : user.billingEntitlement?.source === 'trial' && runtime?.collectionStatus === 'ready';
        return NextResponse.json({
            processing, paymentProvider: 'dodo',
            collection: collectionReady ? 'ready' : 'paused',
            ...((!postpaid && local?.customer.provider === 'dodo' && local.customer.environment === 'test'
                && (local.source === 'subscription' || local.lifetimeConversion)) ? { lifetimeConversion: true } : {}),
            ...(replacement ? { replacementSubscription: {
                available: replacement.available,
                ...(replacementPurchase ? { purchase: { operationId: replacementPurchase.operationId, status: replacementPurchase.status,
                    canResume: Boolean(replacementPurchase.url) } } : {}),
            } } : {}),
            ...(!postpaid && local?.source === 'subscription' && local.customer.provider === 'dodo' && local.customer.environment === 'test'
                ? { immediateUpgrade: projectImmediateUpgrade(readImmediateUpgrade(user), paidImmediateUpgradeEnabled(runtime)) } : {}),
            purchase: operation ? { operationId: operation.operationId, status: operation.status } : undefined,
            billingSyncPending: !local && Boolean(operation),
            usageReady,
            prepaid: {
                ...getPrepaidState(user), autoTopup: metered || postpaid ? undefined : automaticTopupStatus(user.localAutomaticTopup),
                historyAvailable: Boolean(user.billingAccount?.prepaidFundedMicros),
            },
            meteredOverage,
            postpaidOverage,
            usagePricing: tariff ? localUsagePricing(tier, tariff.tariffs) : undefined,
            scheduledUsagePricing: tariff?.upcoming ? {
                effectiveAt: tariff.upcoming.effectiveAt.toISOString(), pricing: localUsagePricing(tier, tariff.upcoming.tariffs),
            } : undefined,
            capabilities: {
                manualTopUps: canFundUsage && Boolean(connection?.manualWalletOffer),
                automaticTopUps: canFundUsage && user.billingSettings.allowOverage && Boolean(connection?.automaticTopupOffer),
                portal: Boolean(connection?.adapter.customerPortal),
                planChanges: Boolean(!metered && !postpaid && runtime?.planChangesEnabled && local && (local.terms.interval === 'month' || runtime.scope.environment === 'test')
                    && usageReady && canScheduleAtRenewal(local) && !isPendingLocalPlanChange(local.planChange)),
            },
            renewalRecovery: publicRenewalRecovery(user, Boolean(runtime?.collectionEnabled && dodoRenewalRetryEnabled(runtime.scope.environment))),
            subscription: local?.source === 'subscription' && (local.subscription || postpaid)
                ? { paidThrough: local.paidThrough?.end, cancelAtPeriodEnd: local.cancelAtPeriodEnd } : undefined,
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}

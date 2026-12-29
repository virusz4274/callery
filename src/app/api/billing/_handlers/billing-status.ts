import { NextRequest, NextResponse } from 'next/server';
import { requireBillingUser, billingErrorResponse } from '@/lib/billing-runtime/http';
import { getMongoDb } from '@/lib/mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { processingAvailability } from '@/lib/processing-availability';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { usagePricePresentation as localUsagePricing } from '@/lib/billing/usage-presentation';
import type { User } from '@/lib/db/types';
import { lifetimeUsageCovers, localServiceCovers, sameExternalReference } from '@/lib/billing/local-account';
import { retainedStoragePreview } from '@/lib/billing/storage-preview';
import { MICROS_PER_CENT } from '@/lib/billing/catalog';
import { currentLocalUsagePeriod, monthlyUsageMicros } from '@/lib/billing/local-usage';
import { nextUsageInvoiceAt } from '@/lib/billing/postpaid-collection';
import { collectionThreshold, postpaidUsageCovers, samePostpaidCycle, type PostpaidReceipt } from '@/lib/billing/postpaid-usage';
import type { PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from '@/lib/billing-runtime/dodo-config';
import { readReplacementSubscription, readRetiredPostpaidReceipts } from '@/lib/billing-runtime/replacement-subscription';
import type { PostpaidOverageStatus } from '@/lib/billing/public-types';
import { storageAddonsStatus } from '@/lib/billing-runtime/storage-addon';
import { storageAddonForRenewal } from '@/lib/billing/storage-addon';
import { finalPostpaidChargeMinor, POSTPAID_MINIMUM_MINOR, USAGE_TERMS } from '../../../../../shared/postpaid-terms';

async function postpaidOverageStatus(user: User, local: NonNullable<User['localBilling']>, retired: PostpaidReceipt[], adapter?: PaymentProviderAdapter): Promise<PostpaidOverageStatus> {
    const state = user.billingAccount?.postpaidUsage, pending = state?.pending;
    const requiresSetup = local.source === 'lifetime' && !state && !local.lifetimeUsageCheckout?.reviewRequired;
    const baseMinor = local.source === 'subscription' && !local.cancelAtPeriodEnd ? local.terms.price.amountMinor : 0;
    const renewalPack = pending?.kind === 'renewal' ? pending.storageAddon
        : state && !state.closedAt && baseMinor ? storageAddonForRenewal(local, state.cycle)?.storageAddon : undefined;
    const nextStorageAddonMinor = renewalPack?.amountMinor ?? 0;
    const unpaidMinor = Math.floor((state?.outstandingMicros ?? 0) / MICROS_PER_CENT);
    const plan = local.source === 'lifetime' ? 'lifetime' : local.terms.planKey === 'pro' ? 'pro' : 'standard';
    const period = currentLocalUsagePeriod(user.billingAccount, local);
    const nextChargeMinor = pending?.kind === 'renewal' || pending?.kind === 'final' ? pending.amountMinor
        : local.source === 'subscription' && local.cancelAtPeriodEnd ? finalPostpaidChargeMinor(unpaidMinor)
        : local.source === 'lifetime' && unpaidMinor < POSTPAID_MINIMUM_MINOR ? 0 : baseMinor + nextStorageAddonMinor + unpaidMinor;
    const receipts = [...new Map([...retired, ...Object.values(state?.receipts ?? {})]
        .map(receipt => [receipt.operationId, receipt])).values()].sort((a, b) => +b.paidAt - +a.paidAt);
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
        storagePreview: retainedStoragePreview(user),
        ...(user.storageRecovery?.contractId === local.contractId ? { storageRecoveryDeadline: user.storageRecovery.purgeAt.toISOString() } : {}),
        ...(requiresSetup && local.lifetimeUsageCheckout?.url ? { canResumeSetup: true } : {}),
        ...(local.feeWaiver ? { feeWaived: true } : {}),
        usage: local.lifetimeUsageCheckout?.usage ?? user.billingSettings.usage,
        monthlyCommittedMinor: period ? Math.ceil(monthlyUsageMicros(user.billingAccount!.localUsage!, period) / MICROS_PER_CENT) : 0,
        ...(requiresSetup ? { requiresSetup: true } : {}),
        ...(local.lifetimeUsageCheckout && !local.lifetimeUsageCheckout.reviewRequired ? { setupPending: true } : {}),
        ...(state?.issue || local.lifetimeUsageCheckout?.reviewRequired || (state && !postpaidUsageCovers(state) && !state.closedAt)
            ? { usageNeedsAttention: true } : {}),
        ...(state?.issue ? { issue: state.issue } : local.lifetimeUsageCheckout?.reviewRequired ? { issue: 'payment_unverified' } : {}),
        unpaidMinor, thresholdMinor: state ? collectionThreshold(state) : USAGE_TERMS[plan].thresholdMinor, baseMinor,
        nextChargeMinor,
        ...(nextStorageAddonMinor ? { nextStorageAddonMinor } : {}),
        ...(state && !state.closedAt ? { nextChargeAt: nextUsageInvoiceAt(state).toISOString() } : {}),
        ...(pending ? { pendingMinor: pending.amountMinor } : {}),
        ...(state?.finalWriteOff ? { waivedMinor: Math.floor(state.finalWriteOff.micros / MICROS_PER_CENT) } : {}),
        ...(pending?.retryable && state?.issue === 'payment_failed' ? { retry: { operationId: pending.operationId, amountMinor: pending.amountMinor } } : {}),
        ...(actionUrl ? { actionUrl } : {}),
        receipts: receipts.slice(0, 16).map(receipt => ({ operationId: receipt.operationId, kind: receipt.kind,
            baseMinor: receipt.baseMinor, usageMinor: receipt.usageMinor, grossMinor: receipt.grossMinor, paidAt: receipt.paidAt.toISOString(),
            ...(receipt.storageAddon ? { storageAddonMinor: receipt.storageAddon.amountMinor, storageAddonName: receipt.storageAddon.name } : {}),
            ...(receipt.kind === 'renewal' ? { previouslyPaidMinor: receipts.reduce((total, other) => total + (other.kind === 'threshold'
                && other.contractId === receipt.contractId && !other.reversal && samePostpaidCycle(receipt.cycle, other.cycle) ? other.usageMinor : 0), 0) } : {}),
            ...(receipt.reversal ? { reversal: receipt.reversal } : {}),
        })),
    };
}

export async function GET(req: NextRequest) {
    try {
        const user = await requireBillingUser(req, false);
        const db = await getMongoDb();
        const processing = await processingAvailability(db);
        const local = user.localBilling;
        const paidAccess = Boolean(local && localServiceCovers(local));
        const usageReady = Boolean(local && paidAccess && !user.billingRecovery && !hasBlockingBillingReview(user.billingReview)
            && lifetimeUsageCovers(local, new Date(), user.billingAccount?.postpaidUsage));
        const runtime = await loadConfiguredDodoRuntime(db).then(configured => {
            assertConfiguredDodoScope(configured, local?.customer ?? local?.offer);
            return configured;
        }).catch(() => null);
        const postpaidOverage = local ? await postpaidOverageStatus(user, local, await readRetiredPostpaidReceipts(db, user.authSubject), runtime?.adapter) : undefined;
        const replacement = local ? await readReplacementSubscription(db, user, runtime) : undefined;
        const replacementPurchase = replacement?.purchase;
        const operation = replacementPurchase ?? (local ? undefined : await findActiveProviderPurchase(user.authSubject, db));
        const tier = local?.source === 'lifetime' ? 'lifetime' : 'recurring';
        const collectionReady = runtime?.collectionStatus === 'ready' && (local || user.billingEntitlement?.source === 'trial');
        return NextResponse.json({
            processing, paymentProvider: 'dodo',
            collection: collectionReady ? 'ready' : 'paused',
            ...(replacement ? { replacementSubscription: {
                available: replacement.available,
                ...(replacementPurchase ? { purchase: { operationId: replacementPurchase.operationId, status: replacementPurchase.status,
                    canResume: Boolean(replacementPurchase.url) } } : {}),
            } } : {}),
            purchase: operation ? { operationId: operation.operationId, status: operation.status } : undefined,
            billingSyncPending: !local && Boolean(operation),
            usageReady,
            postpaidOverage,
            storageAddons: storageAddonsStatus(user, runtime),
            usagePricing: local ? localUsagePricing(tier, local.tariffs) : undefined,
            capabilities: { portal: Boolean(local?.customer && runtime?.adapter.customerPortal) },
            subscription: local?.source === 'subscription'
                ? { paidThrough: local.paidThrough?.end, cancelAtPeriodEnd: local.cancelAtPeriodEnd } : undefined,
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}

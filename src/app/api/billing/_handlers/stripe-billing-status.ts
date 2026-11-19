import { NextResponse } from 'next/server';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import type { processingAvailability } from '@/lib/processing-availability';
import { effectiveBillingEntitlementSource } from '@/lib/stripe/entitlement-source';
import { hasBillingIssue } from '@/lib/access-control-common';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { paidBasePeriodCovers } from '@/lib/stripe/ledger';
import { hasVerifiedMetering, sourcePlanUsableWhileAwaitingPayment } from '@/lib/stripe/billing-types';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { BILLING_OPERATIONS, isBlockingBillingOperation, operationSummary, type BillingChangeOperation } from '@/lib/stripe/plan-change';
import { PREPAID_TOPUPS, type PrepaidTopup } from '@/lib/stripe/prepaid-topup';
import { usagePricingTier } from '@/lib/billing/catalog';
import { usagePricePresentation } from '@/lib/stripe/usage-presentation';
import { USAGE_PRICE_ROLLOUTS, type UsagePriceRollout } from '@/lib/stripe/usage-price-rollout';
import { publicAutomaticTopUp, publicBillingOperation } from './public-projection';

export async function readLegacyStripeBillingStatus(db: Db, user: User, processing: Awaited<ReturnType<typeof processingAvailability>>, legacy: boolean) {
    const operatorFunded = effectiveBillingEntitlementSource(user) === 'admin';
    const scheduledChange = operatorFunded ? null : await db.collection<BillingChangeOperation>(BILLING_OPERATIONS).findOne({
        authSubject: user.authSubject, customerId: user.stripeCustomerId, subscriptionId: user.stripeSubscriptionId, state: 'scheduled',
    });
    const transitionPending = Boolean(user.billingEntitlement?.source === 'subscription' && !paidBasePeriodCovers(user, new Date())
        || user.billingSchedule && user.billingSchedule.state !== 'ready'
        && (user.billingSchedule.state !== 'scheduled' || user.billingSchedule.effectiveAt && user.billingSchedule.effectiveAt <= new Date()));
    const scheduled = operatorFunded ? null : await db.collection<UsagePriceRollout>(USAGE_PRICE_ROLLOUTS).findOne({ authSubject: user.authSubject, customerId: user.stripeCustomerId,
        generation: user.stripeCustomerGeneration || 0, subscriptionId: user.stripeSubscriptionId,
        state: { $in: ['scheduled', 'preparing', 'prepared', 'applying'] }, noticedAt: { $exists: true } });
    const failedTopup = await db.collection<PrepaidTopup>(PREPAID_TOPUPS).findOne({ authSubject: user.authSubject, state: 'needs_review' });
    const scheduledOperation = scheduledChange ? operationSummary(scheduledChange) : undefined;
    return NextResponse.json({
        operation: legacy ? user.billingOperation : publicBillingOperation(user.billingOperation),
        scheduledChange: legacy ? scheduledOperation : publicBillingOperation(scheduledOperation),
        ...(legacy ? { billingSchedule: user.billingSchedule } : {}),
        processing, billingSyncPending: transitionPending,
        prepaid: { ...getPrepaidState(user), autoTopup: legacy ? user.automaticTopup : publicAutomaticTopUp(user.automaticTopup) },
        administratorFunded: operatorFunded,
        usagePricing: operatorFunded ? undefined : usagePricePresentation(usagePricingTier(user), user.billingUsageTariffs),
        scheduledUsagePricing: scheduled?.effectiveAt ? { effectiveAt: scheduled.effectiveAt.toISOString(), pricing: usagePricePresentation(usagePricingTier(user), scheduled.targetTariffs) } : undefined,
        fundingHeld: Boolean(user.billingGrantTransfer),
        usageReady: operatorFunded ? !hasBillingIssue(user)
            : !transitionPending && !user.billingGrantTransfer && !hasBlockingBillingReview(user.billingReview) && !hasBlockingFinancialReview(user.billingAccount) && hasVerifiedMetering(user)
                && (!isBlockingBillingOperation(user) || sourcePlanUsableWhileAwaitingPayment(user)) && !Object.keys(user.stripePaymentIssues || {}).length,
        automaticTopupIssue: failedTopup?.kind === 'automatic' ? 'Add usage credit manually before re-enabling automatic top-ups.' : undefined },
    { headers: { 'Cache-Control': 'private, no-store' } });
}

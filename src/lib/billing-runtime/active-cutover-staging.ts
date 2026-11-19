import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import type Stripe from 'stripe';
import type { User } from '@/lib/db/types';
import { withBillingLease } from './account-lock';
import { MAX_CLEARANCE_AGE_MS, MigrationAuthorizationError, sourceFence } from './migration-handoff';
import { readReviewedStripeMigration } from './migration-staging';
import type { BillingMigrationActiveCutover } from './migration-types';
import { previewStripeActiveCutover, type StripeSourceClearanceInput } from './stripe-source-clearance';

/** Adopt an independently verified Stripe cancellation. Changes are confined to the local account fence. */
export async function stageActiveStripeCutover(db: Db, stripe: Stripe, input: StripeSourceClearanceInput, clock = () => new Date()) {
    return withBillingLease(db, input.subject, async (user, owner) => {
        const existing = user.billingMigrationActiveCutover;
        if (existing) {
            if (existing.reviewId === input.reviewId && existing.sourceScope.merchantAccount === input.merchantAccount
                && existing.sourceScope.environment === input.environment) return existing;
            throw new MigrationAuthorizationError('An active cutover is already staged for this account.');
        }
        const paid = user.billingPaidBasePeriod;
        if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingMigrationWalletRetirement
            || user.billingMigration || user.billingProviderSelection || user.localBilling || user.billingRecovery?.purgingAt || user.billingRecovery?.purgedAt
            || user.billingEntitlement?.source !== 'subscription' || user.stripeSubscriptionStatus !== 'active'
            || !user.stripeCustomerId || !user.stripeSubscriptionId || !paid?.invoiceId) {
            throw new MigrationAuthorizationError('An active paid Stripe subscription with no other migration is required.');
        }
        if (await db.collection('billing_provider_purchases').findOne({ subject: user.authSubject, activeSlot: { $type: 'string' } })) {
            throw new MigrationAuthorizationError('Resolve the existing provider purchase before staging cutover.');
        }
        const proof = await previewStripeActiveCutover(db, stripe, input, clock(), { billingLeaseOwner: owner });
        if (!proof.stageEligible) throw new MigrationAuthorizationError(`Active cutover staging blocked (${proof.blockers.join(', ')}).`);
        const verified = await readReviewedStripeMigration(db, input.subject, input.reviewId);
        const now = clock();
        if (paid.end.getTime() !== verified.proposedCutoverAt.getTime() || verified.sourceCheckpointId !== proof.sourceCheckpointId
            || now >= paid.end || now.getTime() - Date.parse(proof.observedAt) > MAX_CLEARANCE_AGE_MS) {
            throw new MigrationAuthorizationError('Review the latest paid-through boundary before staging cutover.');
        }
        const staged: BillingMigrationActiveCutover = {
            version: 1, id: randomUUID(), reviewId: input.reviewId, sourceCheckpointId: proof.sourceCheckpointId,
            sourceScope: { provider: 'stripe', merchantAccount: input.merchantAccount, environment: input.environment },
            sourceCustomerId: user.stripeCustomerId, sourceSubscriptionId: user.stripeSubscriptionId, sourceCustomerGeneration: user.stripeCustomerGeneration ?? 0,
            paidInvoiceId: paid.invoiceId, paidThrough: paid.end, stagedAt: now,
        };
        const claimed = await db.collection<User>('users').updateOne(sourceFence(user, owner), { $set: { billingMigrationActiveCutover: staged } });
        if (!claimed.matchedCount) throw new MigrationAuthorizationError('The Stripe account changed while staging cutover.');
        return staged;
    });
}

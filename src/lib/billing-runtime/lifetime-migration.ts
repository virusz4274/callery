import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MongoServerError, type Db } from 'mongodb';
import type Stripe from 'stripe';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { type LocalBillingAccount, sameExternalReference } from '@/lib/billing/local-account';
import { findPublishedOffer, readOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference, type ExternalReference, type ProviderScope } from '@/lib/billing/providers/contract';
import { withBillingLease } from './account-lock';
import type { ConfiguredDodoRuntime } from './dodo-config';
import { migrationEvidenceKey } from './migration-baseline';
import { archiveStripeHistory, matchesSource, MAX_CLEARANCE_AGE_MS, MigrationAuthorizationError, sourceFence, sourceUsable } from './migration-handoff';
import { readReviewedStripeMigration } from './migration-staging';
import { RETIRED_STRIPE_FIELDS, type BillingMigration } from './migration-types';
import { inspectStripeLifetimeSettlement, type StripeSourceClearanceInput } from './stripe-source-clearance';

export interface StripeLifetimeHandoffInput extends StripeSourceClearanceInput {
    destinationMerchantAccount: string;
    destinationCustomerId: string;
    catalogVersion: string;
}

type AppliedLifetime = Extract<BillingMigration, { state: 'applied'; sourceKind: 'lifetime' }>;
interface DestinationClaim { _id: string; subject: string; customer: ExternalReference<'customer'>; claimedAt: Date }

async function claimLifetimeCustomer(db: Db, subject: string, customer: ExternalReference<'customer'>, now: Date) {
    const ownsCustomer = { $ne: subject };
    const scopeFields = (path: string) => Object.fromEntries(Object.entries(customer).map(([field, value]) => [`${path}.${field}`, value]));
    const userMatch = { authSubject: ownsCustomer, ...scopeFields('localBilling.customer') };
    const occupied = await Promise.all([
        db.collection<User>(Collections.USERS).findOne(userMatch, { projection: { _id: 1 } }),
        db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(userMatch, { projection: { _id: 1 } }),
        db.collection('billing_provider_purchases').findOne({ subject: ownsCustomer, ...scopeFields('customer') }, { projection: { _id: 1 } }),
    ]);
    if (occupied.some(Boolean)) throw new MigrationAuthorizationError('The destination customer belongs to a different account.');
    const claims = db.collection<DestinationClaim>('billing_lifetime_migration_customers');
    const id = migrationEvidenceKey('dodo-lifetime-customer', JSON.stringify([customer.provider, customer.merchantAccount, customer.environment, customer.id]));
    try {
        await claims.updateOne({ _id: id }, { $setOnInsert: { subject, customer, claimedAt: now } }, { upsert: true });
    } catch (error) {
        if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
    }
    const claim = await claims.findOne({ _id: id });
    if (claim?.subject !== subject || !sameExternalReference(claim.customer, customer)) {
        throw new MigrationAuthorizationError('The destination customer is already claimed by a different account.');
    }
}

/** Transfer proven Lifetime ownership and the existing wallet in one user update, with no payment operation. */
export async function applyStripeLifetimeMigration(db: Db, stripe: Stripe, runtime: ConfiguredDodoRuntime,
    input: StripeLifetimeHandoffInput, clock = () => new Date()): Promise<AppliedLifetime> {
    const destinationScope: ProviderScope = { provider: 'dodo', environment: input.environment, merchantAccount: input.destinationMerchantAccount };
    const sourceScope: ProviderScope = { provider: 'stripe', environment: input.environment, merchantAccount: input.merchantAccount };
    const customer = externalReference(destinationScope, 'customer', input.destinationCustomerId);
    const { adapter, publication } = runtime;
    if (!isDeepStrictEqual(runtime.scope, destinationScope) || !isDeepStrictEqual(adapter.scope, destinationScope)) {
        throw new MigrationAuthorizationError('Select the matching Dodo connection for this Lifetime handoff.');
    }
    const users = db.collection<User>(Collections.USERS);
    return withBillingLease(db, input.subject, async (current, owner) => {
        const previous = current.billingMigration;
        if (previous?.state === 'applied' && previous.sourceKind === 'lifetime' && previous.reviewId === input.reviewId
            && previous.destinationOffer.catalogVersion === input.catalogVersion && isDeepStrictEqual(previous.sourceScope, sourceScope)
            && sameExternalReference(previous.destinationCustomer, customer) && current.localBilling?.contractId === previous.destinationContractId
            && sameExternalReference(current.localBilling.customer, customer)) return previous;
        if (!runtime.collectionEnabled || !publication || !adapter.migrationCustomer || !adapter.catalog || !isDeepStrictEqual(publication.scope, destinationScope)) {
            throw new MigrationAuthorizationError('Select the accepted Dodo connection and published Lifetime offer.');
        }
        if (!sourceUsable(current, 'lifetime') || previous || current.billingProviderSelection || !current.billingEntitlement) {
            throw new MigrationAuthorizationError('The original Lifetime usage contract must be definitively ended before handoff.');
        }
        if (await db.collection('billing_provider_purchases').findOne({ subject: input.subject, activeSlot: { $type: 'string' } })) {
            throw new MigrationAuthorizationError('Reconcile the existing provider purchase before the Lifetime handoff.');
        }
        const reviewed = await readReviewedStripeMigration(db, input.subject, input.reviewId);
        const destinationOffer = findPublishedOffer(publication, 'lifetime', input.catalogVersion);
        if (destinationOffer.interval !== 'lifetime' || destinationOffer.allowance.storageBytes || destinationOffer.allowance.transcriptionSeconds
            || reviewed.source.usage.storageAllowanceBytes || reviewed.source.usage.transcriptionAllowanceSeconds) {
            throw new MigrationAuthorizationError('The source and destination Lifetime terms must have no recurring resource allowances.');
        }
        await adapter.migrationCustomer.verifyLifetimeOwner(customer, reviewed.source.accountKey);
        await adapter.catalog.verifyOffer({ offer: destinationOffer.offer, price: destinationOffer.price, purpose: 'lifetime' });
        const { preview, lifetimeSettlement } = await inspectStripeLifetimeSettlement(db, stripe, input, clock(), { billingLeaseOwner: owner });
        if (!preview.sourceClearanceObserved || !lifetimeSettlement) {
            throw new MigrationAuthorizationError(`Lifetime source clearance blocked (${preview.blockers.join(', ')}).`);
        }
        const now = clock();
        if (now.getTime() - Date.parse(preview.observedAt) > MAX_CLEARANCE_AGE_MS
            || !await matchesSource(db, current, owner, preview.sourceCheckpointId, 'lifetime')
            || (await readOfferPublication(db, destinationScope))?._id !== publication._id
            || (await readReviewedStripeMigration(db, input.subject, input.reviewId)).sourceCheckpointId !== reviewed.sourceCheckpointId) {
            throw new MigrationAuthorizationError('The Lifetime terms or source changed during handoff.');
        }
        await claimLifetimeCustomer(db, input.subject, customer, now);
        const payment = externalReference(sourceScope, 'payment', lifetimeSettlement.paymentIntentId);
        const contractId = `lifetime-migration:${migrationEvidenceKey('stripe-lifetime-handoff-v1', JSON.stringify([sourceScope, payment.id]))}`;
        const { planKey, displayName, catalogVersion, price, interval, allowance, tariffs, offer } = destinationOffer;
        const localBilling: LocalBillingAccount = {
            version: 1, contractId, customer, offer, source: 'lifetime', state: 'active', initialPayment: payment, activatedAt: now,
            terms: { planKey, ...(displayName ? { displayName } : {}), catalogVersion, price, interval }, allowance, tariffs,
        };
        const applied: AppliedLifetime = {
            version: 1, state: 'applied', sourceKind: 'lifetime', authorizationId: randomUUID(), reviewId: input.reviewId, sourceScope,
            sourceCheckpointId: preview.sourceCheckpointId,
            sourceClearanceFingerprint: migrationEvidenceKey('stripe-lifetime-clearance-v1', JSON.stringify(preview)),
            proposedCutoverAt: reviewed.proposedCutoverAt, authorizedAt: now, appliedAt: now,
            destinationContractId: contractId, destinationCustomer: customer, destinationOffer, retiredStripe: archiveStripeHistory(current),
            sourceLifetimePayment: { payment, chargeId: lifetimeSettlement.chargeId, amountMinor: lifetimeSettlement.preview.amountMinor, currency: 'USD',
                ...('invoiceId' in lifetimeSettlement && lifetimeSettlement.invoiceId && lifetimeSettlement.conversionOperationId
                    ? { invoice: { id: lifetimeSettlement.invoiceId, conversionOperationId: lifetimeSettlement.conversionOperationId } } : {}) },
            ...(preview.walletRetirementReviewId ? { walletRetirementReviewId: preview.walletRetirementReviewId } : {}),
        };
        const write = await users.updateOne(sourceFence(current, owner), {
            $set: { localBilling, billingMigration: applied, billingProviderSelection: 'dodo', planKey, billingCatalogVersion: catalogVersion,
                billingEntitlement: { ...current.billingEntitlement, reference: contractId }, 'billingSettings.allowOverage': false, updatedAt: now },
            $unset: Object.fromEntries([...RETIRED_STRIPE_FIELDS, 'billingRecovery', 'lifetimePurchase', 'lifetimeUsageSetup'].map(field => [field, ''])),
        });
        if (!write.matchedCount) throw new MigrationAuthorizationError('The account changed while applying the Lifetime handoff.');
        return applied;
    });
}

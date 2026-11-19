import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type Stripe from 'stripe';
import type { Db, Filter } from 'mongodb';
import type { User } from '@/lib/db/types';
import { sameExternalReference, type BillingMigrationCheckout, type LocalBillingOffer } from '@/lib/billing/local-account';
import { RETIRED_STRIPE_FIELDS, type BillingMigration, type BillingMigrationWalletRetirement, type RetiredStripeBilling } from './migration-types';
import { findPublishedOffer, readOfferPublication } from '@/lib/billing/offer-catalog';
import { PaymentProviderError, type ProviderScope } from '@/lib/billing/providers/contract';
import type { VerifiedProviderPurchase } from '@/lib/billing/purchases';
import { billingFence, withBillingLease } from './account-lock';
import { migrationEvidenceKey } from './migration-baseline';
import { readReviewedStripeMigration } from './migration-staging';
import { readStripeMigrationBaseline } from './stripe-migration-reader';
import { previewStripeSourceClearance, previewStripeWalletRetirement, type StripeSourceClearanceInput } from './stripe-source-clearance';
import { hasEndedLifetimeUsageSetup } from './stripe-lifetime-ownership';

const CHECKOUT_WINDOW_MS = 30 * 60_000;
export const MAX_CLEARANCE_AGE_MS = 5 * 60_000;
const sourceFields = [...RETIRED_STRIPE_FIELDS, 'billingEntitlement', 'billingCatalogVersion'] as const;
export class MigrationAuthorizationError extends Error {}
const reviewBlocked = () => new PaymentProviderError('unsupported', 'This billing migration needs a new review before starting a purchase.');

export function matchesMigrationDestination(authorization: BillingMigration, terms: LocalBillingOffer) {
    const { migration: _marker, ...commercialTerms } = terms;
    return isDeepStrictEqual(authorization.destinationOffer, commercialTerms);
}

export function sourceUsable(user: User, kind: 'subscription' | 'lifetime' = 'subscription') {
    return !user.disabled && !user.softDelete?.isDeleted && !user.teamInvitationPending && !user.localBilling && !user.billingRecovery?.purgingAt && !user.billingRecovery?.purgedAt
        && user.billingEntitlement?.source === kind && user.stripeSubscriptionStatus === 'canceled' && Boolean(user.stripeCustomerId && user.stripeSubscriptionId)
        && (kind === 'subscription' || hasEndedLifetimeUsageSetup(user));
}

export function sourceFence(user: User, owner: string): Filter<User> {
    return {
        ...billingFence(user, owner), ...Object.fromEntries(sourceFields.map(field => [field, user[field] === undefined ? { $exists: false } : user[field]])),
        localBilling: { $exists: false }, stripeCustomerSync: { $exists: false }, billingGrantTransfer: { $exists: false },
        billingProviderSelection: user.billingProviderSelection ?? { $exists: false },
        billingMigration: user.billingMigration ?? { $exists: false }, billingReview: user.billingReview ?? { $exists: false },
        billingMigrationWalletRetirement: user.billingMigrationWalletRetirement ?? { $exists: false },
        billingMigrationActiveCutover: user.billingMigrationActiveCutover ?? { $exists: false },
        billingRecovery: user.billingRecovery ?? { $exists: false }, softDelete: user.softDelete ?? { $exists: false }, teamInvitationPending: { $ne: true },
        planKey: user.planKey, uploadReservations: user.uploadReservations ?? { $exists: false },
        storageUsed: user.storageUsed, transcriptionUsed: user.transcriptionUsed, billingSettings: user.billingSettings,
        lifetimePurchase: user.lifetimePurchase ?? { $exists: false }, lifetimeUsageSetup: user.lifetimeUsageSetup ?? { $exists: false },
        ...(user.billingAccount ? { 'billingAccount.revision': user.billingAccount.revision } : { billingAccount: { $exists: false } }),
    };
}

async function matchesSourceCheckpoint(db: Db, user: User, expected: string, owner?: string, kind: 'subscription' | 'lifetime' = 'subscription') {
    if (!sourceUsable(user, kind)) return false;
    const snapshot = await readStripeMigrationBaseline(db, user.authSubject, { billingLeaseOwner: owner, authorizationId: user.billingMigration?.authorizationId });
    return 'checkpointId' in snapshot && snapshot.checkpointId === expected && !snapshot.blockers.includes('source_changed_during_read');
}

export async function matchesSource(db: Db, user: User, owner: string, expected: string, kind: 'subscription' | 'lifetime' = 'subscription') {
    return user.stripeBillingLease?.owner === owner && matchesSourceCheckpoint(db, user, expected, owner, kind);
}

function hasAuthorizedWalletRetirement(user: User, migration: BillingMigration) {
    const approval = user.billingMigrationWalletRetirement;
    if (!migration.walletRetirementReviewId) return !approval;
    return approval?.reviewId === migration.walletRetirementReviewId && approval.sourceCheckpointId === migration.sourceCheckpointId
        && isDeepStrictEqual(approval.sourceScope, migration.sourceScope);
}

export async function hasCurrentMigrationSource(db: Db, user: User, owner?: string) {
    return user.billingMigration?.state === 'authorized' && (!owner || user.stripeBillingLease?.owner === owner)
        && user.billingMigration.activeCutoverId === user.billingMigrationActiveCutover?.id
        && hasAuthorizedWalletRetirement(user, user.billingMigration)
        && matchesSourceCheckpoint(db, user, user.billingMigration.sourceCheckpointId, owner);
}

/** Persist the approved pause before any eligible funding grant is expired outside the app. */
export async function armStripeWalletRetirement(db: Db, stripe: Stripe, input: StripeSourceClearanceInput, clock = () => new Date()) {
    return withBillingLease(db, input.subject, async (current, owner) => {
        const kind = current.billingEntitlement?.source === 'lifetime' ? 'lifetime' : 'subscription';
        if (!sourceUsable(current, kind) || current.billingMigration || current.billingProviderSelection) {
            throw new MigrationAuthorizationError('An ended Stripe subscription with no destination selection is required.');
        }
        const reviewed = await readReviewedStripeMigration(db, input.subject, input.reviewId);
        const existing = current.billingMigrationWalletRetirement;
        if (existing) {
            if (existing.reviewId === input.reviewId && existing.sourceScope.merchantAccount === input.merchantAccount
                && existing.sourceScope.environment === input.environment && await matchesSource(db, current, owner, reviewed.source.checkpointId, kind)) return existing;
            throw new MigrationAuthorizationError('An existing Stripe retirement approval requires review before changing its scope.');
        }
        const { preview, retirementCandidate } = await previewStripeWalletRetirement(db, stripe, input, clock(), { billingLeaseOwner: owner });
        if (!retirementCandidate) throw new MigrationAuthorizationError(`Wallet retirement blocked (${preview.blockers.join(', ')}).`);
        const now = clock();
        if (now.getTime() - Date.parse(preview.observedAt) > MAX_CLEARANCE_AGE_MS || now >= reviewed.proposedCutoverAt
            || !await matchesSource(db, current, owner, retirementCandidate.sourceCheckpointId, kind)) {
            throw new MigrationAuthorizationError('The account or proposed boundary changed during retirement review.');
        }
        const retirement: BillingMigrationWalletRetirement = { ...retirementCandidate, version: 1, armedAt: now };
        const claimed = await db.collection<User>('users').updateOne(sourceFence(current, owner), { $set: { billingMigrationWalletRetirement: retirement } });
        if (!claimed.matchedCount) throw new MigrationAuthorizationError('The account changed while approving the Stripe wallet retirement.');
        return retirement;
    });
}

export interface StripeMigrationAuthorizationInput extends StripeSourceClearanceInput {
    destinationMerchantAccount: string;
    planKey: string;
    catalogVersion: string;
}

/** The explicit operator authorization fetches a fresh provider clearance and grants only one destination purchase. */
export async function authorizeStripeMigration(db: Db, stripe: Stripe, input: StripeMigrationAuthorizationInput, clock = () => new Date()) {
    const scope: ProviderScope = { provider: 'dodo', environment: input.environment, merchantAccount: input.destinationMerchantAccount };
    if (!scope.merchantAccount || !input.planKey || !input.catalogVersion) throw new MigrationAuthorizationError('Select a published recurring destination offer and merchant.');
    let publication: Awaited<ReturnType<typeof readOfferPublication>>;
    if (scope.environment === 'live') {
        const { loadConfiguredDodoRuntime } = await import('./dodo-config');
        const runtime = await loadConfiguredDodoRuntime(db);
        if (!runtime?.collectionEnabled || runtime.scope.provider !== scope.provider || runtime.scope.environment !== scope.environment
            || runtime.scope.merchantAccount !== scope.merchantAccount) {
            throw new MigrationAuthorizationError('Live migration enrollment requires the accepted Dodo collection runtime for this merchant.');
        }
        publication = runtime.publication;
    } else publication = await readOfferPublication(db, scope);
    if (!publication) throw new MigrationAuthorizationError('Publish the destination offer before approving this handoff.');
    const destinationOffer = findPublishedOffer(publication, input.planKey, input.catalogVersion);
    if (destinationOffer.interval === 'lifetime' || destinationOffer.price.amountMinor <= 0) throw new MigrationAuthorizationError('The destination requires a paid recurring offer.');
    const reviewed = await readReviewedStripeMigration(db, input.subject, input.reviewId);
    const users = db.collection<User>('users');
    const before = await users.findOne({ authSubject: input.subject });
    if (!before || !sourceUsable(before)) throw new MigrationAuthorizationError('The original Stripe contract must be definitively ended before authorization.');
    const observation = await previewStripeSourceClearance(db, stripe, input, clock(), { authorizationId: before.billingMigration?.authorizationId });
    if (!observation.sourceClearanceObserved) throw new MigrationAuthorizationError(`Source clearance blocked (${observation.blockers.join(', ')}).`);
    return withBillingLease(db, input.subject, async (current, owner) => {
        const now = clock();
        if (now.getTime() - Date.parse(observation.observedAt) > MAX_CLEARANCE_AGE_MS
            || !await matchesSource(db, current, owner, observation.sourceCheckpointId)) throw new MigrationAuthorizationError('The source changed during authorization. Review a fresh checkout handoff.');
        if (observation.walletRetirementReviewId && !isDeepStrictEqual(current.billingMigrationWalletRetirement, before.billingMigrationWalletRetirement)) {
            throw new MigrationAuthorizationError('Wallet retirement approval changed during source clearance.');
        }
        if (!isDeepStrictEqual(current.billingMigrationActiveCutover, before.billingMigrationActiveCutover)
            || observation.activeCutoverId !== current.billingMigrationActiveCutover?.id) {
            throw new MigrationAuthorizationError('The staged cutover changed during source clearance.');
        }
        await readReviewedStripeMigration(db, input.subject, input.reviewId);
        const previous = current.billingMigration;
        if (previous?.state === 'authorized' && previous.checkoutUntil > now) {
            if (previous.reviewId !== input.reviewId || !matchesMigrationDestination(previous, destinationOffer)) throw reviewBlocked();
            return previous;
        }
        const pending = await db.collection('billing_provider_purchases').findOne({ subject: current.authSubject,
            purpose: { $in: ['subscription', 'lifetime'] }, activeSlot: { $type: 'string' } });
        if (pending) throw new MigrationAuthorizationError('Resolve the original destination purchase before approving another handoff.');
        const authorization: BillingMigration = {
            version: 1, state: 'authorized', authorizationId: randomUUID(), reviewId: input.reviewId,
            sourceCheckpointId: observation.sourceCheckpointId, sourceClearanceFingerprint: migrationEvidenceKey('stripe-source-clearance-v1', JSON.stringify(observation)),
            sourceScope: { provider: 'stripe', merchantAccount: input.merchantAccount, environment: input.environment },
            proposedCutoverAt: reviewed.proposedCutoverAt, authorizedAt: now, checkoutUntil: new Date(now.getTime() + CHECKOUT_WINDOW_MS), destinationOffer,
            ...(observation.walletRetirementReviewId ? { walletRetirementReviewId: observation.walletRetirementReviewId } : {}),
            ...(observation.activeCutoverId ? { activeCutoverId: observation.activeCutoverId } : {}),
        };
        const claimed = await users.updateOne(sourceFence(current, owner), { $set: { billingMigration: authorization, billingProviderSelection: 'dodo' } });
        if (!claimed.matchedCount) throw new MigrationAuthorizationError('The account changed while authorizing this checkout.');
        return authorization;
    });
}

export async function loadAuthorizedMigrationCheckout(db: Db, user: User, owner: string, terms: LocalBillingOffer, now = new Date()): Promise<BillingMigrationCheckout | undefined> {
    const migration = user.billingMigration;
    if (!migration) return;
    if (migration.state !== 'authorized' || user.billingProviderSelection !== 'dodo' || now < migration.authorizedAt || now >= migration.checkoutUntil
        || migration.activeCutoverId !== user.billingMigrationActiveCutover?.id
        || !hasAuthorizedWalletRetirement(user, migration) || !matchesMigrationDestination(migration, terms)
        || !await matchesSource(db, user, owner, migration.sourceCheckpointId)) throw reviewBlocked();
    return { authorizationId: migration.authorizationId, reviewId: migration.reviewId, initiatedAt: now.toISOString() };
}

export function archiveStripeHistory(user: User): RetiredStripeBilling {
    const ordinary = sourceFields.filter(field => !['pendingCheckout', 'billingOperation', 'usageBillingBootstrap'].includes(field));
    const history: RetiredStripeBilling = { ...Object.fromEntries(ordinary.flatMap(field => user[field] === undefined ? [] : [[field, user[field]]])),
        overageConsent: user.billingSettings.allowOverage };
    if (user.pendingCheckout) {
        const { attemptId, sessionId, planKey, priceId, phase, createdAt, expiresAt } = user.pendingCheckout;
        history.pendingCheckout = { attemptId, ...(sessionId ? { sessionId } : {}), planKey, priceId, phase, createdAt, expiresAt };
    }
    if (user.billingOperation) {
        const { paymentUrl: _url, error: _error, ...operation } = user.billingOperation;
        history.billingOperation = operation;
    }
    if (user.usageBillingBootstrap) {
        const { lastErrorCode: _error, ...bootstrap } = user.usageBillingBootstrap;
        history.usageBillingBootstrap = bootstrap;
    }
    if (user.lifetimePurchase) history.lifetimePurchase = user.lifetimePurchase;
    if (user.lifetimeUsageSetup) {
        const { checkoutSessionId, subscriptionId, generation, priceIds } = user.lifetimeUsageSetup;
        history.lifetimeUsageSetup = { checkoutSessionId, ...(subscriptionId ? { subscriptionId } : {}),
            ...(generation !== undefined ? { generation } : {}), priceIds };
    }
    return history;
}

/** Compose the handoff and the verified destination payment in the same account CAS. */
export async function verifyMigrationActivation(db: Db, user: User, owner: string | undefined,
    proof: Exclude<VerifiedProviderPurchase, { purpose: 'wallet_topup' }>, now = new Date()) {
    const migration = user.billingMigration;
    const marker = proof.terms.migration;
    if (!migration && !marker) return;
    const initiated = marker && Date.parse(marker.initiatedAt);
    if (!owner || migration?.state !== 'authorized' || user.billingProviderSelection !== 'dodo' || !marker || initiated === undefined || !Number.isFinite(initiated)
        || migration.authorizationId !== marker.authorizationId || migration.reviewId !== marker.reviewId || proof.purpose !== 'subscription' || proof.subject !== user.authSubject
        || !sameExternalReference(proof.offer, migration.destinationOffer.offer) || proof.scope.provider !== proof.offer.provider
        || proof.scope.merchantAccount !== proof.offer.merchantAccount || proof.scope.environment !== proof.offer.environment
        || proof.price.currency !== migration.destinationOffer.price.currency || proof.price.amountMinor !== migration.destinationOffer.price.amountMinor
        || initiated < migration.authorizedAt.valueOf() || initiated >= migration.checkoutUntil.valueOf() || initiated > now.valueOf()
        || proof.periodStart < migration.proposedCutoverAt || proof.periodEnd <= now || !matchesMigrationDestination(migration, proof.terms)
        || migration.activeCutoverId !== user.billingMigrationActiveCutover?.id
        || !hasAuthorizedWalletRetirement(user, migration) || !await matchesSource(db, user, owner, migration.sourceCheckpointId)) throw reviewBlocked();
    const retiredStripe = archiveStripeHistory(user);
    const applied: Extract<BillingMigration, { state: 'applied' }> = { ...migration, state: 'applied', appliedAt: now,
        destinationContractId: proof.operationId, destinationPayment: proof.payment, retiredStripe };
    const unset = Object.fromEntries([...RETIRED_STRIPE_FIELDS, 'billingRecovery'].map(field => [field, '']));
    return { filter: sourceFence(user, owner), applied, unset };
}

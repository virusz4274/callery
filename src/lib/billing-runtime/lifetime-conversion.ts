import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { storageMilliGiB } from '@/lib/billing/catalog';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import {
    localServiceCovers, sameExternalReference, type LifetimeConversionCheckout, type LocalBillingAccount, type LocalBillingOffer,
} from '@/lib/billing/local-account';
import { findPublishedOffer } from '@/lib/billing/offer-catalog';
import { PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import { findActiveProviderPurchase, startProviderPurchase, type VerifiedProviderPurchase } from '@/lib/billing/purchases';
import type { LifetimeConversionQuote, LifetimeConversionView } from '@/lib/billing/public-types';
import { assertUsageTariff, quoteUsageQuantity } from '@/lib/billing/usage-tariff';
import { usagePricePresentation } from '@/lib/billing/usage-presentation';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import type { ConfiguredDodoRuntime } from './dodo-config';
import { isPendingLocalPlanChange } from './scheduled-plan-change';
import { immediateUpgradeInProgress } from '@/lib/billing/immediate-upgrade-state';

const unavailable = (message: string) => new PaymentProviderError('unsupported', message);
type LifetimeProof = Extract<VerifiedProviderPurchase, { purpose: 'lifetime' }>;
export type LifetimeConversionConsent = Omit<LifetimeConversionQuote, 'name' | 'usagePricing'> & { acceptStorageAndTerms: boolean };

function ownsSource(account: LocalBillingAccount | undefined, source: LifetimeConversionCheckout) {
    return account?.source === 'subscription' && account.contractId === source.sourceContractId
        && sameExternalReference(account.subscription, source.sourceSubscription) && sameExternalReference(account.offer, source.sourceOffer);
}

function ownsConfiguredCustomer(account: LocalBillingAccount | undefined, runtime: ConfiguredDodoRuntime | null) {
    return account && runtime && sameExternalReference(account.customer, { ...runtime.scope, kind: 'customer', id: account.customer.id });
}

function eligibleSource(user: User, adapter: PaymentProviderAdapter) {
    const account = user.localBilling;
    if (!adapter.recurring || !adapter.paymentHistory || adapter.scope.provider !== 'dodo' || adapter.scope.environment !== 'test'
        || !account?.subscription || account.source !== 'subscription' || account.terms.usageMeters || !account.paidThrough || account.lifetimeConversion
        || immediateUpgradeInProgress(user.billingImmediateUpgrade)
        || !localServiceCovers(account) || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending
        || user.billingRecovery || hasBlockingBillingReview(user.billingReview)
        || isPendingLocalPlanChange(account.planChange) || (account.renewalRecovery && account.renewalRecovery.state !== 'quoted')
        || !sameExternalReference(account.customer, { ...adapter.scope, kind: 'customer', id: account.customer.id })) return;
    return { account, subscription: account.subscription, coverage: account.paidThrough, recurring: adapter.recurring };
}

function verifyLifetimeOffer(terms: LocalBillingOffer) {
    const { interval, price, tariffs, allowance } = terms;
    if (interval !== 'lifetime' || price.currency !== 'USD'
        || !Number.isSafeInteger(price.amountMinor) || price.amountMinor <= 0
        || tariffs.storage.usageTier !== 'lifetime' || tariffs.storage.kind !== 'storage'
        || tariffs.transcription.usageTier !== 'lifetime' || tariffs.transcription.kind !== 'transcription'
        || allowance.storageBytes !== 0 || allowance.transcriptionSeconds !== 0) {
        throw unavailable('This Lifetime offer has not been verified.');
    }
    assertUsageTariff(tariffs.storage);
    assertUsageTariff(tariffs.transcription);
}

function quote(user: User, coverage: Date, terms: LocalBillingOffer): LifetimeConversionQuote {
    verifyLifetimeOffer(terms);
    return {
        planKey: terms.planKey, catalogVersion: terms.catalogVersion, name: terms.displayName ?? 'Lifetime',
        priceMinor: terms.price.amountMinor, currency: terms.price.currency, coverageEnd: coverage.toISOString(),
        storageBytes: user.storageUsed, storageMicros: quoteUsageQuantity(terms.tariffs.storage, storageMilliGiB(user.storageUsed)).floorMicros,
        usagePricing: usagePricePresentation('lifetime', terms.tariffs),
        ...(terms.usageMeters ? { overageBilling: 'metered' as const } : {}),
    };
}

export async function readLifetimeConversion(db: Db, user: User, runtime: ConfiguredDodoRuntime | null): Promise<LifetimeConversionView> {
    const account = user.localBilling;
    const conversion = account?.lifetimeConversion;
    if (conversion) return {
        quotes: [], state: conversion.state, coverageEnd: (account?.paidThrough ?? conversion.sourceCoverage)?.end.toISOString(),
        cancelAtPeriodEnd: account?.cancelAtPeriodEnd === true,
    };
    const purchase = await findActiveProviderPurchase(user.authSubject, 'lifetime_conversion', db);
    if (purchase) return { quotes: [], purchase: runtime?.collectionEnabled && ownsConfiguredCustomer(account, runtime)
        ? purchase : { operationId: purchase.operationId, status: purchase.status } };
    const source = runtime && eligibleSource(user, runtime.adapter);
    const publication = runtime?.publication;
    const quotes = source && publication && runtime?.collectionEnabled
        ? publication.offers.filter(offer => offer.interval === 'lifetime' && !offer.postpaid)
            .map(offer => quote(user, source.coverage.end, findPublishedOffer(publication, offer.planKey, offer.catalogVersion))) : [];
    return { quotes };
}

export async function startLifetimeConversion(db: Db, runtime: ConfiguredDodoRuntime, subject: string, consent: LifetimeConversionConsent, appOrigin: string) {
    return withBillingLease(db, subject, async user => {
        const pending = await findActiveProviderPurchase(subject, 'lifetime_conversion', db);
        if (pending) return ownsConfiguredCustomer(user.localBilling, runtime) ? pending : { operationId: pending.operationId, status: pending.status };
        const source = eligibleSource(user, runtime.adapter);
        if (!source || !runtime.collectionEnabled || !runtime.publication) {
            throw unavailable('Lifetime conversion is unavailable for this subscription.');
        }
        const { account, subscription, recurring, coverage } = source;
        const terms = findPublishedOffer(runtime.publication, consent.planKey, consent.catalogVersion);
        const current = quote(user, coverage.end, terms);
        if (!consent.acceptStorageAndTerms || consent.coverageEnd !== current.coverageEnd || consent.priceMinor !== current.priceMinor
            || consent.currency !== current.currency || consent.storageBytes !== current.storageBytes || consent.storageMicros !== current.storageMicros) {
            throw unavailable('Review and accept the latest Lifetime offer and storage estimate before checkout.');
        }
        const remote = await recurring.retrieve(subscription);
        if (!observedSource(remote, account) || remote.status !== 'active' || remote.scheduledChange
            || Date.parse(remote.nextBillingAt) !== coverage.end.getTime()) {
            throw unavailable('The current subscription is still being reconciled. Review Billing & Plans before continuing.');
        }
        const operationId = randomUUID();
        const returnUrl = new URL('/settings?tab=billing&lifetimeConversion=1', appOrigin);
        const conversion: LifetimeConversionCheckout = {
            sourceContractId: account.contractId, sourceSubscription: subscription, sourceOffer: account.offer,
            quotedCoverageEnd: current.coverageEnd, quotedStorageBytes: current.storageBytes, quotedStorageMicros: current.storageMicros,
        };
        return startProviderPurchase({ subject, offerVersion: terms.catalogVersion, terms: { ...terms, conversion },
            request: { operationId, purpose: 'lifetime', offer: terms.offer, price: terms.price, customer: account.customer,
                returnUrl: returnUrl.href, cancelUrl: returnUrl.href } }, { db, adapter: runtime.adapter });
    });
}

/** Pin confirmed collection before requesting a change to the source contract. */
export async function recordLifetimeConversionPayment(db: Db, user: User, owner: string, proof: LifetimeProof) {
    const { terms } = proof, source = terms.conversion, account = user.localBilling;
    if (!source || !account || proof.scope.provider !== 'dodo' || proof.scope.environment !== 'test'
        || !sameExternalReference(account.customer, proof.customer) || !sameExternalReference(terms.offer, proof.offer)
        || terms.catalogVersion !== proof.offerVersion || terms.price.currency !== proof.price.currency
        || terms.price.amountMinor !== proof.price.amountMinor) throw unavailable('The paid Lifetime conversion requires review.');
    verifyLifetimeOffer(terms);
    const previous = account.lifetimeConversion;
    if (previous?.operationId === proof.operationId && sameExternalReference(previous.payment, proof.payment)) return true;
    if (previous || !ownsSource(account, source) || !account.paidThrough
        || account.paidThrough.end.getTime() < Date.parse(source.quotedCoverageEnd)) {
        throw unavailable('The paid Lifetime conversion no longer matches its source contract.');
    }
    return Boolean((await db.collection<User>(Collections.USERS).updateOne(
        { ...billingFence(user, owner), localBilling: account },
        { $set: { 'localBilling.lifetimeConversion': { operationId: proof.operationId, state: 'paid', payment: proof.payment,
            terms: { ...terms, conversion: source }, paidAt: new Date() } } },
    )).matchedCount);
}

function observedSource(observed: SubscriptionSnapshot, account: LocalBillingAccount) {
    return sameExternalReference(observed.subscription, account.subscription) && sameExternalReference(observed.customer, account.customer)
        && sameExternalReference(observed.offer, account.offer);
}

export function matchesLifetimeConversionCapture(payment: PaymentSnapshot, account: LocalBillingAccount) {
    const conversion = account.lifetimeConversion;
    return Boolean(conversion && sameExternalReference(payment.payment, conversion.payment) && sameExternalReference(payment.customer, account.customer)
        && payment.status === 'succeeded' && payment.kind === 'one_time'
        && payment.correlation?.operationId === conversion.operationId && payment.correlation.purpose === 'lifetime'
        && payment.total.currency === conversion.terms.price.currency && payment.netMinor === conversion.terms.price.amountMinor
        && payment.total.amountMinor >= payment.netMinor && payment.products.length === 1 && payment.products[0].quantity === 1
        && sameExternalReference(payment.products[0].offer, conversion.terms.offer));
}

export async function recordPendingConversionReversal(db: Db, payment: PaymentSnapshot) {
    if (payment.reversals === 'none') return;
    const { provider, merchantAccount, environment, id } = payment.payment;
    const owned = {
        'localBilling.source': 'subscription', 'localBilling.lifetimeConversion.state': { $in: ['paid', 'payment_review'] },
        'localBilling.lifetimeConversion.payment.provider': provider, 'localBilling.lifetimeConversion.payment.merchantAccount': merchantAccount,
        'localBilling.lifetimeConversion.payment.environment': environment, 'localBilling.lifetimeConversion.payment.id': id,
        'localBilling.customer.id': payment.customer.id, 'localBilling.customer.provider': payment.customer.provider,
        'localBilling.customer.merchantAccount': payment.customer.merchantAccount, 'localBilling.customer.environment': payment.customer.environment,
    };
    const active = await db.collection<User>(Collections.USERS).updateOne({ ...owned, 'softDelete.isDeleted': { $ne: true } },
        { $set: { 'localBilling.lifetimeConversion.state': 'payment_review' } });
    if (active.matchedCount) return { state: 'active' } as const;
    const erased = await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(owned, { projection: { authSubject: 1 } });
    if (erased) return { state: 'erased', subject: erased.authSubject } as const;
}

/** Run after subscription reconciliation so a newly paid renewal remains part of the source coverage. */
export async function advanceLifetimeConversion(
    db: Db, adapter: PaymentProviderAdapter, subject: string, endedBeforeHistory: boolean, now = new Date(),
) {
    return withBillingLease(db, subject, async (user, owner) => {
        const account = user.localBilling, conversion = account?.lifetimeConversion, coverage = account?.paidThrough;
        if (!account?.subscription || !conversion || conversion.state !== 'paid' || !coverage || !adapter.recurring
            || adapter.scope.provider !== 'dodo' || adapter.scope.environment !== 'test' || user.disabled || user.softDelete?.isDeleted
            || user.teamInvitationPending || user.billingRecovery?.purgingAt || account.state !== 'active'
            || hasBlockingBillingReview(user.billingReview)
            || immediateUpgradeInProgress(user.billingImmediateUpgrade)
            || Object.keys(account.reversalReviews ?? {}).length || !ownsSource(account, conversion.terms.conversion)
            || isPendingLocalPlanChange(account.planChange)) return;
        const [payment, observed] = await Promise.all([
            adapter.retrievePayment(conversion.payment), adapter.recurring.retrieve(account.subscription),
        ]);
        if (!matchesLifetimeConversionCapture(payment, account) || payment.reversals !== 'none' || !observedSource(observed, account) || observed.scheduledChange
            || Date.parse(observed.nextBillingAt) !== coverage.end.getTime()) {
            throw unavailable('The paid Lifetime conversion is awaiting verified source and payment evidence.');
        }
        if (observed.status === 'active') {
            if (now >= coverage.end) return; // Reconcile a boundary already in progress before requesting cancellation.
            if (!observed.cancelAtPeriodEnd) {
                const stopped = await adapter.recurring.cancelAtPeriodEnd(account.subscription);
                if (!observedSource(stopped, account) || !stopped.cancelAtPeriodEnd
                    || Date.parse(stopped.nextBillingAt) !== coverage.end.getTime()) throw unavailable('Subscription cancellation is still being verified.');
            }
            if (!account.cancelAtPeriodEnd) await db.collection<User>(Collections.USERS).updateOne(
                { ...billingFence(user, owner), localBilling: account }, { $set: { 'localBilling.cancelAtPeriodEnd': true } });
            return;
        }
        // A history read taken before termination can miss an already initiated renewal.
        if (!endedBeforeHistory || observed.status !== 'ended' || now < coverage.end || Object.keys(user.billingAccount?.localUsage?.uploads ?? {}).length
            || Object.keys(user.uploadReservations ?? {}).length) return;

        const { terms } = conversion;
        const next: LocalBillingAccount = {
            version: 1, contractId: conversion.operationId, source: 'lifetime', customer: account.customer, state: 'active',
            offer: terms.offer, initialPayment: conversion.payment, allowance: terms.allowance, tariffs: terms.tariffs,
            terms: { planKey: terms.planKey, displayName: terms.displayName, catalogVersion: terms.catalogVersion, interval: 'lifetime', price: terms.price,
                ...(terms.usageMeters ? { usageMeters: terms.usageMeters } : {}) },
            ...(terms.lifetimeUsageOffer ? { lifetimeUsageOffer: terms.lifetimeUsageOffer } : {}),
            activatedAt: now, lifetimeConversion: { ...conversion, state: 'applied', sourceCoverage: coverage, sourceInitialPayment: account.initialPayment },
        };
        const stoppedAuto = user.localAutomaticTopup && { ...user.localAutomaticTopup, enabled: false,
            coverRequestedUsage: false, coverStorageUploads: false, revision: user.localAutomaticTopup.revision + 1 };
        const applied = await db.collection<User>(Collections.USERS).updateOne({
            ...billingFence(user, owner), localBilling: account, storageUsed: user.storageUsed,
            billingAccount: user.billingAccount ?? { $exists: false }, uploadReservations: user.uploadReservations ?? { $exists: false },
            localAutomaticTopup: user.localAutomaticTopup ?? { $exists: false },
        }, { $set: {
            localBilling: next, planKey: terms.planKey,
            billingEntitlement: { source: 'lifetime', reference: conversion.operationId, grantedAt: now },
            storageAllocation: 0, transcriptionAllocation: 0, transcriptionUsed: 0,
            ...(terms.usageMeters ? { 'billingSettings.allowOverage': false } : {}),
            ...(stoppedAuto ? { localAutomaticTopup: stoppedAuto } : {}), updatedAt: now,
        }, $unset: { billingRecovery: '' } });
        if (!applied.matchedCount) throw new BillingBusyError();
    });
}

import 'server-only';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Db } from 'mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { localServiceCovers, sameExternalReference, type LocalBillingAccount, type LocalBillingOffer, type LocalPlanChange } from '@/lib/billing/local-account';
import { canScheduleAtRenewal, RENEWAL_SCHEDULE_MARGIN_MS } from '@/lib/billing/renewal-boundary';
import { findPublishedOffer, readOfferPublication } from '@/lib/billing/offer-catalog';
import { PaymentProviderError, type PaymentProviderAdapter, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import type { PlanChangeQuote } from '@/lib/billing/public-types';
import { usagePricePresentation } from '@/lib/billing/usage-presentation';
import { sameUsageTariffRate } from '@/lib/billing/usage-tariff';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { billingFence, BillingBusyError, withBillingLease } from './account-lock';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { immediateUpgradeInProgress } from '@/lib/billing/immediate-upgrade-state';

const quoteLifetimeMs = 15 * 60_000;
const scheduleWorking = ['submitting', 'scheduled', 'canceling', 'needs_review'] as const;

function unavailable(message: string) {
    return new PaymentProviderError('unsupported', message);
}

function sameRetailRates(account: LocalBillingAccount, target: Omit<LocalBillingOffer, 'offer'>) {
    return target.planKey !== account.terms.planKey && target.price.currency === account.terms.price.currency
        && sameUsageTariffRate(target.tariffs.storage, account.tariffs.storage)
        && sameUsageTariffRate(target.tariffs.transcription, account.tariffs.transcription);
}

export function isSupportedImmediateUpgrade(account: LocalBillingAccount, target: Omit<LocalBillingOffer, 'offer'>) {
    return !account.terms.usageMeters && !target.usageMeters && !account.terms.postpaid && !target.postpaid
        && target.price.amountMinor > account.terms.price.amountMinor
        && target.allowance.storageBytes >= account.allowance.storageBytes
        && target.allowance.transcriptionSeconds >= account.allowance.transcriptionSeconds
        && target.interval === account.terms.interval && sameRetailRates(account, target);
}

export function isSupportedRenewalChange(account: LocalBillingAccount, target: Omit<LocalBillingOffer, 'offer'>, providerIsTest: boolean) {
    const from = account.terms.interval;
    const to = target.interval;
    if (account.terms.usageMeters || target.usageMeters || account.terms.postpaid || target.postpaid
        || from === 'lifetime' || to === 'lifetime' || target.price.amountMinor <= 0) return false;
    if ((from === 'year' || to === 'year') && !providerIsTest) return false;
    if (from !== to) return sameRetailRates(account, target);
    return isSupportedImmediateUpgrade(account, target) || (target.price.amountMinor < account.terms.price.amountMinor
        && target.allowance.storageBytes <= account.allowance.storageBytes
        && target.allowance.transcriptionSeconds <= account.allowance.transcriptionSeconds
        && sameRetailRates(account, target));
}

export function isPendingLocalPlanChange(change: LocalPlanChange | undefined) {
    return change && !change.immediateQuote && scheduleWorking.some(state => state === change.state);
}

export function quotedLocalPlanChange(change: LocalPlanChange): PlanChangeQuote {
    const immediate = change.immediateQuote;
    return {
        id: change.id, expiresAt: change.expiresAt.toISOString(), effectiveAt: change.effectiveAt.toISOString(),
        targetPlanKey: change.target.planKey, targetCatalogVersion: change.target.catalogVersion, currency: change.target.price.currency,
        ...(change.target.interval !== 'lifetime' ? { targetInterval: change.target.interval } : {}),
        usagePricing: usagePricePresentation('recurring', change.target.tariffs),
        amountDueMinor: immediate?.due.amountMinor ?? 0, baseCreditMinor: 0,
        lines: immediate ? [
            { description: 'Prorated upgrade before tax', amountMinor: immediate.due.amountMinor - immediate.taxMinor },
            { description: 'Tax', amountMinor: immediate.taxMinor },
        ] : [{ description: 'Base price at renewal before tax', amountMinor: change.target.price.amountMinor }],
        requiresPayment: Boolean(immediate), storageOverageConsent: change.storageOverageConsent, retainedStorageBytes: change.retainedStorageBytes,
        timing: immediate ? 'immediate' : 'period_end',
        ...(immediate ? { confirmable: false } : {}),
    };
}

export function publicLocalPlanChange(change: LocalPlanChange) {
    return { id: change.id, targetPlanKey: change.target.planKey, effectiveAt: change.effectiveAt.toISOString(), sourcePlanUsable: true,
        state: ['submitting', 'canceling'].includes(change.state) ? 'needs_review' : change.state,
        ...(['submitting', 'canceling', 'needs_review'].includes(change.state)
            ? { error: 'The provider has not confirmed this change. Refresh billing to check its status.' } : {}) };
}

function ownedAccount(user: User) {
    const account = user.localBilling;
    if (!account?.subscription || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending
        || user.billingRecovery?.purgingAt || hasBlockingBillingReview(user.billingReview)) {
        throw unavailable('This subscription needs review before changing plans.');
    }
    return { account, subscription: account.subscription };
}

function verifyRemote(remote: SubscriptionSnapshot, account: LocalBillingAccount) {
    if (!sameExternalReference(account.subscription, remote.subscription)
        || !sameExternalReference(account.customer, remote.customer) || !sameExternalReference(account.offer, remote.offer)) {
        throw unavailable('The provider subscription has changed. Refresh billing before changing plans.');
    }
}

function matchesSchedule(change: LocalPlanChange, remote: SubscriptionSnapshot) {
    return !!remote.scheduledChange && sameExternalReference(change.target.offer, remote.scheduledChange.offer)
        && Date.parse(remote.scheduledChange.effectiveAt) === change.effectiveAt.valueOf()
        && (!change.remoteChangeId || change.remoteChangeId === remote.scheduledChange.id);
}

async function setChange(db: Db, user: User, owner: string, change: LocalPlanChange, prior: LocalPlanChange | undefined) {
    const updated = await db.collection<User>(Collections.USERS).updateOne({
        ...billingFence(user, owner), 'localBilling.contractId': user.localBilling!.contractId,
        'localBilling.state': user.localBilling!.state, 'localBilling.paidThrough': user.localBilling!.paidThrough ?? { $exists: false },
        'localBilling.planChange': prior ?? { $exists: false },
    }, { $set: { 'localBilling.planChange': change, updatedAt: new Date() } });
    if (!updated.matchedCount) throw new BillingBusyError();
}

export async function buildPlanChangeQuote(db: Db, adapter: PaymentProviderAdapter, user: User, planKey: string, version: string,
    timing: 'period_end' | 'immediate', now: Date): Promise<LocalPlanChange> {
    const { account, subscription } = ownedAccount(user);
    const immediate = timing === 'immediate';
    const interval = account.terms.interval;
    const sourcePeriod = account.paidThrough;
    const allowImmediate = immediate && adapter.scope.environment === 'test' && !!adapter.previewImmediatePlanChange
        && (interval === 'month' || interval === 'year') && !account.cancelAtPeriodEnd && localServiceCovers(account, now);
    const allowScheduled = !immediate && !!adapter.scheduledPlanChanges && canScheduleAtRenewal(account, now);
    if (!adapter.recurring || !adapter.catalog || !sourcePeriod || (!allowScheduled && !allowImmediate)
        || isPendingLocalPlanChange(account.planChange)) throw unavailable('A new plan change cannot be previewed for this subscription.');
    const publication = await readOfferPublication(db, adapter.scope);
    if (!publication) throw unavailable('Publish an offer before previewing a plan change.');
    const target = findPublishedOffer(publication, planKey, version);
    const eligible = immediate ? isSupportedImmediateUpgrade(account, target) : isSupportedRenewalChange(account, target, adapter.scope.environment === 'test');
    if (!eligible || sameExternalReference(account.offer, target.offer)) {
        throw unavailable(immediate ? 'Choose a higher plan with the same billing interval and usage rates.'
            : 'Choose an eligible recurring plan with the same usage rates.');
    }
    const remote = await adapter.recurring.retrieve(subscription);
    verifyRemote(remote, account);
    const nextRenewal = sourcePeriod.end;
    if (remote.status !== 'active' || remote.scheduledChange || remote.cancelAtPeriodEnd || Date.parse(remote.nextBillingAt) !== nextRenewal.valueOf()) {
        throw unavailable('The provider renewal date or plan schedule changed. Refresh billing to continue.');
    }
    if (target.interval === 'lifetime') throw unavailable('This preview requires a recurring plan.');
    await adapter.catalog.verifyOffer({ offer: target.offer, price: target.price, interval: target.interval, purpose: 'subscription' });
    let immediateQuote: LocalPlanChange['immediateQuote'];
    if (immediate && adapter.previewImmediatePlanChange) {
        const quote = await adapter.previewImmediatePlanChange({ subscription, customer: account.customer,
            targetOffer: target.offer, targetPrice: target.price, interval: target.interval,
            paidPeriod: { startsAt: sourcePeriod.start.toISOString(), endsAt: sourcePeriod.end.toISOString() } });
        const effective = Date.parse(quote.effectiveAt);
        if (!Number.isSafeInteger(quote.due.amountMinor) || !Number.isSafeInteger(quote.taxMinor)
            || quote.taxMinor < 0 || quote.due.amountMinor <= quote.taxMinor || quote.due.currency !== target.price.currency
            || !Number.isFinite(effective) || effective < sourcePeriod.start.valueOf() || effective >= nextRenewal.valueOf()) {
            throw unavailable('The processor has not verified an immediate upgrade price for this paid period.');
        }
        immediateQuote = { ...quote, sourcePayment: sourcePeriod.payment };
    }
    const expiresAt = new Date(Math.min(now.valueOf() + quoteLifetimeMs, nextRenewal.valueOf() - RENEWAL_SCHEDULE_MARGIN_MS));
    if (new Date() >= expiresAt) throw unavailable('The plan-change preview expired. Try again in the next paid period.');
    const change: LocalPlanChange = {
        id: randomUUID(), state: 'quoted', target, effectiveAt: immediateQuote ? new Date(immediateQuote.effectiveAt) : nextRenewal,
        sourceVersion: account.terms.catalogVersion, expiresAt,
        retainedStorageBytes: user.storageUsed, storageOverageConsent: user.storageUsed > target.allowance.storageBytes,
        ...(immediateQuote ? { immediateQuote } : {}),
    };
    return change;
}

export async function previewLocalPlanChange(db: Db, adapter: PaymentProviderAdapter, subject: string, planKey: string, version: string,
    timing: 'period_end' | 'immediate' = 'period_end', now = new Date()) {
    if (timing === 'immediate') {
        const users = db.collection<User>(Collections.USERS);
        const user = await users.findOne({ authSubject: subject });
        if (!user) throw unavailable('This subscription needs review before previewing a change.');
        const estimate = await buildPlanChangeQuote(db, adapter, user, planKey, version, timing, now);
        // An estimate does not take a lease or replace a pending renewal quote.
        // Verify that the source stayed stable while the provider was reading it.
        const current = await users.findOne({ _id: user._id, authSubject: subject });
        if (!current || !isDeepStrictEqual(current.localBilling, user.localBilling)) {
            throw unavailable('The current plan changed while reading the estimate. Review it again.');
        }
        ownedAccount(current);
        return { ...quotedLocalPlanChange(estimate), estimate: {
            targetName: estimate.target.displayName ?? estimate.target.planKey,
            paidThrough: current.localBilling!.paidThrough!.end.toISOString(),
            renewalPriceMinor: estimate.target.price.amountMinor,
        } };
    }
    return withBillingLease(db, subject, async (user, owner) => {
        const change = await buildPlanChangeQuote(db, adapter, user, planKey, version, timing, now);
        await setChange(db, user, owner, change, user.localBilling?.planChange);
        return quotedLocalPlanChange(change);
    });
}

export async function scheduleLocalPlanChange(db: Db, adapter: PaymentProviderAdapter, subject: string, id: string, consent: boolean) {
    return withBillingLease(db, subject, async (user, owner) => {
        const { account, subscription } = ownedAccount(user);
        const quote = account.planChange;
        if (!quote || quote.id !== id) throw unavailable('Choose a current plan-change preview.');
        if (quote.immediateQuote) throw unavailable('This immediate preview has no confirmed payment option. Request a renewal plan-change quote.');
        if (quote.state !== 'quoted') return publicLocalPlanChange(quote);
        if (immediateUpgradeInProgress(user.billingImmediateUpgrade) || account.lifetimeConversion || await findActiveProviderPurchase(subject, 'lifetime_conversion', db)) {
            throw unavailable('Resolve the open purchase before changing your subscription.');
        }
        if (!adapter.recurring || !adapter.catalog || !adapter.scheduledPlanChanges || !canScheduleAtRenewal(account)
            || new Date() >= quote.expiresAt || account.terms.catalogVersion !== quote.sourceVersion
            || account.paidThrough!.end.valueOf() !== quote.effectiveAt.valueOf()) throw unavailable('The plan-change preview expired. Review a new preview.');
        if ((quote.storageOverageConsent || user.storageUsed > quote.target.allowance.storageBytes) && (!consent || !user.billingSettings.allowOverage)) {
            throw unavailable('Enable prepaid overage or reduce retained storage before scheduling this plan change.');
        }
        const publication = await readOfferPublication(db, adapter.scope);
        const target = publication && findPublishedOffer(publication, quote.target.planKey, quote.target.catalogVersion);
        if (!target || !isSupportedRenewalChange(account, target, adapter.scope.environment === 'test')
            || !sameExternalReference(quote.target.offer, target.offer)) throw unavailable('The published target changed. Review a new preview.');
        const remote = await adapter.recurring.retrieve(subscription);
        verifyRemote(remote, account);
        if (remote.status !== 'active' || remote.scheduledChange || remote.cancelAtPeriodEnd || Date.parse(remote.nextBillingAt) !== quote.effectiveAt.valueOf()) {
            throw unavailable('The provider renewal date or plan schedule changed. Refresh billing to continue.');
        }
        const from = account.terms.interval;
        const to = target.interval;
        if (from === 'lifetime' || to === 'lifetime') throw unavailable('Choose a recurring offer for a plan change at renewal.');
        await adapter.catalog.verifyOffer({ offer: target.offer, price: target.price, interval: to, purpose: 'subscription' });
        if (new Date() >= quote.expiresAt) throw unavailable('The plan-change preview expired. Review a new preview.');
        const submitted = { ...quote, state: 'submitting' as const };
        await setChange(db, user, owner, submitted, quote);
        let result: SubscriptionSnapshot | undefined;
        try {
            result = await adapter.scheduledPlanChanges.schedule({
                subscription, offer: target.offer, operationId: id,
                ...(from === 'year' || to === 'year' ? {
                    fullRenewal: {
                        from, to, effectiveAt: quote.effectiveAt.toISOString(), sourceOffer: account.offer,
                        customer: account.customer, targetPrice: target.price,
                    },
                } : {}),
            });
        }
        catch (error) {
            if (error instanceof PaymentProviderError && ['invalid_request', 'unsupported', 'preflight_failed'].includes(error.code)) {
                await setChange(db, user, owner, { ...submitted, state: 'canceled' }, submitted);
                throw error;
            }
            // A fresh read can resolve an uncertain write without repeating it.
            result = await adapter.recurring.retrieve(subscription).catch(() => undefined);
        }
        const confirmed = result && validOwnedSchedule(result, account, submitted);
        const next: LocalPlanChange = confirmed
            ? { ...submitted, state: 'scheduled', remoteChangeId: result!.scheduledChange!.id }
            : { ...submitted, state: 'needs_review' };
        await setChange(db, user, owner, next, submitted);
        return publicLocalPlanChange(next);
    });
}

function validOwnedSchedule(remote: SubscriptionSnapshot, account: LocalBillingAccount, change: LocalPlanChange) {
    return sameExternalReference(account.subscription, remote.subscription) && sameExternalReference(account.customer, remote.customer)
        && sameExternalReference(account.offer, remote.offer) && matchesSchedule(change, remote);
}

export async function cancelLocalPlanChange(db: Db, adapter: PaymentProviderAdapter, subject: string, id: string) {
    return withBillingLease(db, subject, async (user, owner) => {
        const { account, subscription } = ownedAccount(user);
        const change = account.planChange;
        if (!change || change.id !== id || ['applied', 'canceled'].includes(change.state)) throw unavailable('There is no pending plan change to cancel.');
        if (change.state === 'quoted') {
            await setChange(db, user, owner, { ...change, state: 'canceled' }, change);
            return { canceled: true };
        }
        if (!adapter.recurring || !adapter.scheduledPlanChanges || new Date() >= change.effectiveAt) {
            throw unavailable('This plan change can no longer be canceled before renewal.');
        }
        const remote = await adapter.recurring.retrieve(subscription);
        verifyRemote(remote, account);
        if (!remote.scheduledChange && (change.state === 'scheduled' || change.state === 'canceling')) {
            await setChange(db, user, owner, { ...change, state: 'canceled' }, change);
            return { canceled: true };
        }
        if (!validOwnedSchedule(remote, account, change)) throw unavailable('The provider has not confirmed the pending plan change.');
        const submitted: LocalPlanChange = { ...change, state: 'canceling', remoteChangeId: remote.scheduledChange!.id };
        if (change.state === 'canceling') throw unavailable('The provider is still confirming cancellation. Refresh billing to recheck.');
        await setChange(db, user, owner, submitted, change);
        let result: SubscriptionSnapshot | undefined;
        try { result = await adapter.scheduledPlanChanges.cancel(subscription, submitted.remoteChangeId); }
        catch { result = await adapter.recurring.retrieve(subscription).catch(() => undefined); }
        if (!result || result.scheduledChange) return { canceled: false };
        verifyRemote(result, account);
        if (Date.parse(result.nextBillingAt) !== change.effectiveAt.valueOf()) return { canceled: false };
        await setChange(db, user, owner, { ...submitted, state: 'canceled' }, submitted);
        return { canceled: true };
    });
}

export async function observeScheduledPlanChange(db: Db, user: User, observed: SubscriptionSnapshot) {
    const account = user.localBilling;
    const previous = account?.planChange;
    if (!account || !previous || !isPendingLocalPlanChange(previous)
        || !sameExternalReference(account.subscription, observed.subscription)
        || !sameExternalReference(account.customer, observed.customer)
        || !sameExternalReference(account.offer, observed.offer)
        || Date.parse(observed.nextBillingAt) !== previous.effectiveAt.valueOf()) return previous;
    const needsConfirmation = ['submitting', 'needs_review'].includes(previous.state);
    const confirmed = needsConfirmation && matchesSchedule(previous, observed);
    const gone = !observed.scheduledChange && ['scheduled', 'canceling'].includes(previous.state);
    if (!confirmed && !gone) return previous;
    const next: LocalPlanChange = confirmed
        ? { ...previous, state: 'scheduled', remoteChangeId: observed.scheduledChange!.id }
        : { ...previous, state: 'canceled' };
    const saved = await db.collection<User>(Collections.USERS).updateOne({
        _id: user._id, 'localBilling.contractId': account.contractId, 'localBilling.paidThrough': account.paidThrough,
        'localBilling.planChange': previous,
    }, { $set: { 'localBilling.planChange': next, updatedAt: new Date() } });
    return saved.matchedCount ? next : previous;
}

export function resolvePaidChange(account: LocalBillingAccount, targetOffer: SubscriptionSnapshot['offer'], startsAt: Date) {
    const change = account.planChange;
    return change && !change.immediateQuote && isPendingLocalPlanChange(change) && change.sourceVersion === account.terms.catalogVersion
        && change.effectiveAt.valueOf() === startsAt.valueOf() && sameExternalReference(change.target.offer, targetOffer) ? change : undefined;
}

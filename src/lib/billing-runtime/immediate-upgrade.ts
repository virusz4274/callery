import 'server-only';
import { isDeepStrictEqual } from 'node:util';
import type { Db, Filter } from 'mongodb';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { immediateUpgradeInProgress, type ImmediateUpgradeRecord } from '@/lib/billing/immediate-upgrade-state';
import { localServiceCovers, sameExternalReference, type LocalBillingAccount } from '@/lib/billing/local-account';
import { currentLocalUsagePeriod, increaseLocalPeriodAllowance } from '@/lib/billing/local-usage';
import { findPublishedOffer, readOfferPublication } from '@/lib/billing/offer-catalog';
import { assertProviderReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import type { ImmediateUpgradeView } from '@/lib/billing/public-types';
import { findActiveProviderPurchase } from '@/lib/billing/purchases';
import { RENEWAL_SCHEDULE_MARGIN_MS } from '@/lib/billing/renewal-boundary';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { getBillingAccount } from './account-ledger';
import { billingFence, BillingBusyError, withBillingLease } from './account-lock';
import { buildPlanChangeQuote, isPendingLocalPlanChange, isSupportedImmediateUpgrade } from './scheduled-plan-change';

const rescheduleMs = 60_000;
const historyCollection = 'billing_immediate_upgrade_history';
const users = (db: Db) => db.collection<User>(Collections.USERS);
const unavailable = (message: string) => new PaymentProviderError('unsupported', message);

export interface ImmediateUpgradeAcceptance {
    quoteId: string;
    amountMinor: number;
    currency: 'USD';
    accepted: true;
}

type WriteUpgrade = (next: ImmediateUpgradeRecord) => Promise<void>;

function canCancel(operation: ImmediateUpgradeRecord) {
    return !operation.cancelRequested && ['quoted', 'drafting', 'draft', 'finalizing', 'checkout', 'payment_pending'].includes(operation.phase);
}

export function readImmediateUpgrade(user: User): ImmediateUpgradeView {
    const row = user.billingImmediateUpgrade;
    if (!row) return {};
    const phases = { quoted: 'quoted', drafting: 'preparing', draft: 'preparing', finalizing: 'preparing', checkout: 'checkout_ready',
        payment_pending: 'payment_pending', paid: 'applying', switching: 'applying', voiding: 'payment_pending', returning: 'payment_pending',
        review: 'needs_review', applied: 'applied', canceled: 'canceled' } as const;
    const payableUntil = row.hostedExpiresAt ?? row.terms.expiresAt;
    const canResume = row.phase === 'checkout' && !row.cancelRequested && !row.resultReview && Date.parse(payableUntil) > Date.now();
    const state = row.resultReview && immediateUpgradeInProgress(row) ? 'needs_review'
        : row.phase === 'checkout' && !canResume ? 'payment_pending' : phases[row.phase];
    return { operation: { id: row.id, state, planName: row.target.displayName ?? row.target.planKey,
        grossMinor: row.terms.gross.amountMinor, taxMinor: row.taxMinor, renewalPriceMinor: row.target.price.amountMinor,
        currency: 'USD', paidThrough: row.terms.sourcePaidThrough, quoteExpiresAt: row.quoteExpiresAt.toISOString(),
        acceptanceExpiresAt: payableUntil, canCancel: canCancel(row), ...(canResume && row.url ? { url: row.url } : {}) } };
}

function scopedAdapter(adapter: PaymentProviderAdapter, operation?: ImmediateUpgradeRecord) {
    if (adapter.scope.provider !== 'dodo' || adapter.scope.environment !== 'test' || !adapter.immediateUpgradeInvoices || !adapter.recurring) {
        throw unavailable('Immediate paid upgrades are unavailable for this payment connection.');
    }
    if (operation) assertProviderReference(adapter.scope, 'subscription', operation.terms.subscription);
    return adapter.immediateUpgradeInvoices;
}

function ownsOriginalTerms(user: User, operation: ImmediateUpgradeRecord) {
    const source = user.localBilling, coverage = source?.paidThrough, terms = operation.terms;
    return Boolean(source && coverage && source.source === 'subscription'
        && source.contractId === operation.sourceContractId && source.terms.catalogVersion === operation.sourceOfferVersion
        && sameExternalReference(source.subscription, terms.subscription) && sameExternalReference(source.customer, terms.customer)
        && sameExternalReference(source.offer, terms.sourceOffer) && sameExternalReference(coverage.payment, operation.sourcePayment)
        && coverage.start.valueOf() === operation.sourcePaidFrom.valueOf() && coverage.end.valueOf() === Date.parse(terms.sourcePaidThrough));
}

function canApplyToSource(user: User, operation: ImmediateUpgradeRecord) {
    const source = user.localBilling;
    return Boolean(source?.state === 'active' && ownsOriginalTerms(user, operation)
        && !user.disabled && !user.softDelete?.isDeleted && !user.teamInvitationPending && !user.billingRecovery?.purgingAt
        && !hasBlockingBillingReview(user.billingReview) && !hasBlockingFinancialReview(user.billingAccount)
        && !source.lifetimeConversion && !isPendingLocalPlanChange(source.planChange) && (!source.renewalRecovery || source.renewalRecovery.state === 'quoted')
        && isSupportedImmediateUpgrade(source, operation.target));
}

function sourceMatches(user: User, operation: ImmediateUpgradeRecord, now: Date) {
    const source = user.localBilling;
    return Boolean(source && !source.cancelAtPeriodEnd && localServiceCovers(source, now) && !user.billingRecovery
        && Date.parse(operation.terms.sourcePaidThrough) > +now + RENEWAL_SCHEDULE_MARGIN_MS && canApplyToSource(user, operation));
}

function remoteMatches(remote: SubscriptionSnapshot, operation: ImmediateUpgradeRecord, target = false) {
    return sameExternalReference(remote.subscription, operation.terms.subscription) && sameExternalReference(remote.customer, operation.terms.customer)
        && sameExternalReference(remote.offer, target ? operation.terms.targetOffer : operation.terms.sourceOffer)
        && remote.status === 'active' && !remote.cancelAtPeriodEnd && !remote.scheduledChange
        && Date.parse(remote.nextBillingAt) === Date.parse(operation.terms.sourcePaidThrough) && remote.interval === operation.terms.interval;
}

async function recoverSwitchedSubscription(adapter: PaymentProviderAdapter, remote: SubscriptionSnapshot, row: ImmediateUpgradeRecord) {
    if (remoteMatches(remote, row, true)) return true;
    const { terms } = row;
    const end = Date.parse(remote.nextBillingAt), boundary = Date.parse(terms.sourcePaidThrough);
    if (!(end > boundary) || !adapter.paymentHistory || !remoteMatches({ ...remote, nextBillingAt: terms.sourcePaidThrough }, row, true)) return false;
    const page = await adapter.paymentHistory.list({ customer: terms.customer, subscription: terms.subscription,
        since: new Date(boundary - 86_400_000), status: 'succeeded', limit: 10 });
    if (page.nextPage !== undefined) return false;
    let proofs = 0;
    for (const ref of page.payments) {
        assertProviderReference(adapter.scope, 'payment', ref);
        const paid = await adapter.retrievePayment(ref);
        const period = paid.servicePeriods.length === 1 ? paid.servicePeriods[0] : undefined;
        if (sameExternalReference(paid.payment, ref) && sameExternalReference(paid.customer, terms.customer)
            && paid.kind === 'renewal' && paid.status === 'succeeded' && paid.reversals === 'none'
            && paid.netMinor === terms.targetPrice.amountMinor && paid.total.currency === 'USD'
            && sameExternalReference(period?.subscription, terms.subscription)
            && Date.parse(period!.startsAt) === boundary && Date.parse(period!.endsAt) === end) proofs++;
    }
    return proofs === 1;
}

function hasUploads(user: User) {
    return Boolean(Object.keys(user.uploadReservations ?? {}).length || Object.keys(user.billingAccount?.localUsage?.uploads ?? {}).length);
}

function writeUnderLease(db: Db, collection: typeof Collections.USERS | typeof Collections.BILLING_DELETED_ACCOUNTS, user: User, owner: string): WriteUpgrade {
    return async next => {
        const saved = await db.collection<User>(collection).updateOne({ ...billingFence(user, owner),
            localBilling: user.localBilling ?? { $exists: false }, billingImmediateUpgrade: user.billingImmediateUpgrade ?? { $exists: false },
        }, { $set: { billingImmediateUpgrade: next } });
        if (!saved.matchedCount) throw new BillingBusyError();
        user.billingImmediateUpgrade = next;
    };
}

export async function previewImmediateUpgrade(db: Db, adapter: PaymentProviderAdapter, subject: string, planKey: string, catalogVersion: string, now = new Date()) {
    scopedAdapter(adapter);
    const user = await users(db).findOne({ authSubject: subject });
    if (!user?.localBilling) throw unavailable('An active subscription is required.');
    if (immediateUpgradeInProgress(user.billingImmediateUpgrade)) return readImmediateUpgrade(user);
    const estimate = await buildPlanChangeQuote(db, adapter, user, planKey, catalogVersion, 'immediate', now);
    const source = user.localBilling, paid = source.paidThrough!;
    const quote = estimate.immediateQuote!;
    if (!source.subscription || estimate.target.interval === 'lifetime' || quote.due.currency !== 'USD') throw unavailable('The immediate upgrade terms are unavailable.');
    const operation: ImmediateUpgradeRecord = { id: estimate.id, phase: 'quoted', target: estimate.target,
        sourceContractId: source.contractId, sourceOfferVersion: source.terms.catalogVersion, sourcePayment: paid.payment, sourcePaidFrom: paid.start,
        quoteExpiresAt: estimate.expiresAt, taxMinor: quote.taxMinor, terms: {
            operationId: estimate.id, customer: source.customer, subscription: source.subscription, sourceOffer: source.offer,
            targetOffer: estimate.target.offer, interval: estimate.target.interval, targetPrice: estimate.target.price,
            principal: { currency: 'USD', amountMinor: quote.due.amountMinor - quote.taxMinor }, gross: quote.due,
            sourcePaidThrough: paid.end.toISOString(), expiresAt: new Date(+paid.end - RENEWAL_SCHEDULE_MARGIN_MS).toISOString(),
        } };
    return withBillingLease(db, subject, async (latest, owner) => {
        if (immediateUpgradeInProgress(latest.billingImmediateUpgrade)) return readImmediateUpgrade(latest);
        if (!sourceMatches(latest, operation, now) || !isDeepStrictEqual(source, latest.localBilling)
            || await findActiveProviderPurchase(subject, 'lifetime_conversion', db)) throw unavailable('The current subscription changed. Review a new price.');
        const previous = latest.billingImmediateUpgrade;
        if (previous && previous.phase !== 'quoted') {
            const { url: _url, ...retained } = previous;
            await db.collection<{ _id: string }>(historyCollection).updateOne({ _id: previous.id }, {
                $setOnInsert: { subject, upgrade: retained },
            }, { upsert: true });
        }
        await writeUnderLease(db, Collections.USERS, latest, owner)(operation);
        return readImmediateUpgrade(latest);
    });
}

export async function confirmImmediateUpgrade(db: Db, adapter: PaymentProviderAdapter, subject: string, consent: ImmediateUpgradeAcceptance, now = new Date()) {
    await withBillingLease(db, subject, async (user, owner) => {
        const row = user.billingImmediateUpgrade;
        scopedAdapter(adapter, row);
        if (!row || row.id !== consent.quoteId || consent.accepted !== true || consent.amountMinor !== row.terms.gross.amountMinor
            || consent.currency !== row.terms.gross.currency) throw unavailable('Review and confirm the exact upgrade amount.');
        if (row.phase !== 'quoted') return;
        if (row.quoteExpiresAt <= now || !sourceMatches(user, row, now)
            || await findActiveProviderPurchase(subject, 'lifetime_conversion', db)) throw unavailable('The upgrade estimate expired. Review a new price.');
        const publication = await readOfferPublication(db, adapter.scope);
        if (!publication || !isDeepStrictEqual(row.target, findPublishedOffer(publication, row.target.planKey, row.target.catalogVersion))) {
            throw unavailable('The published upgrade terms changed. Review a new price.');
        }
        await writeUnderLease(db, Collections.USERS, user, owner)({ ...row, phase: 'drafting', nextCheckAt: now });
    });
    return checkImmediateUpgrade(db, adapter, subject, now);
}

async function applyUpgrade(db: Db, user: User, owner: string, operation: ImmediateUpgradeRecord, now: Date) {
    const old = user.localBilling!;
    const target = operation.target;
    if (hasUploads(user)) return;
    const ledger = getBillingAccount(user);
    const period = currentLocalUsagePeriod(ledger, old, now);
    if (period) increaseLocalPeriodAllowance(period, target.allowance);
    const next: LocalBillingAccount = { ...old, offer: target.offer, allowance: target.allowance, tariffs: target.tariffs,
        terms: { planKey: target.planKey, catalogVersion: target.catalogVersion, price: target.price, interval: target.interval,
            ...(target.displayName ? { displayName: target.displayName } : {}) } };
    delete next.planChange;
    delete next.usageTariffRollout;
    const { url: _url, nextCheckAt: _nextCheck, resultReview: _review, ...retained } = operation;
    const saved = await users(db).updateOne({ ...billingFence(user, owner), localBilling: old, billingImmediateUpgrade: operation,
        billingAccount: user.billingAccount ?? { $exists: false }, uploadReservations: user.uploadReservations ?? { $exists: false },
        billingReview: user.billingReview ?? { $exists: false }, teamInvitationPending: { $ne: true },
    }, { $set: { localBilling: next, billingImmediateUpgrade: { ...retained, phase: 'applied' },
        planKey: target.planKey, billingCatalogVersion: target.catalogVersion, storageAllocation: target.allowance.storageBytes,
        transcriptionAllocation: target.allowance.transcriptionSeconds,
        ...(period ? { billingAccount: { ...ledger, revision: ledger.revision + 1 } } : {}), updatedAt: now } });
    if (!saved.matchedCount) throw new BillingBusyError();
    user.billingImmediateUpgrade = { ...retained, phase: 'applied' };
}

function nextPhase(row: ImmediateUpgradeRecord, phase: ImmediateUpgradeRecord['phase'], now: Date, patch: Partial<ImmediateUpgradeRecord> = {}) {
    const { nextCheckAt: _nextCheck, resultReview: _review, url, ...remaining } = row;
    const next: ImmediateUpgradeRecord = { ...remaining, phase, ...(phase === 'checkout' && url ? { url } : {}), ...patch };
    if (immediateUpgradeInProgress(next)) next.nextCheckAt = new Date(+now + rescheduleMs);
    return next;
}

async function checkRefund(adapter: PaymentProviderAdapter, row: ImmediateUpgradeRecord, write: WriteUpgrade, now: Date) {
    const provider = adapter.refunds, payment = row.payment;
    if (!provider || !payment) return write(nextPhase(row, 'review', now));
    const original = await adapter.retrievePayment(payment);
    if (!sameExternalReference(original.payment, payment) || !sameExternalReference(original.customer, row.terms.customer)) {
        return write(nextPhase(row, 'returning', now, { resultReview: true }));
    }
    const candidates = row.refund ? [row.refund] : await provider.listForPayment?.({ payment, customer: row.terms.customer, since: row.sourcePaidFrom }) ?? [];
    for (const ref of candidates.slice(0, 10)) {
        const refund = await provider.retrieve(ref);
        if (!sameExternalReference(ref, refund.refund) || !sameExternalReference(refund.payment, payment) || !sameExternalReference(refund.customer, row.terms.customer)
            || refund.operationId !== row.id || !refund.full) continue;
        if (refund.status === 'reversed' && refund.amount?.currency === row.terms.gross.currency && refund.amount.amountMinor === row.terms.gross.amountMinor) {
            return write(nextPhase(row, 'canceled', now, { refund: ref }));
        }
        return write(nextPhase(row, 'returning', now, { refund: ref, ...(refund.status === 'pending' ? {} : { resultReview: true }) }));
    }
    await write(nextPhase(row, 'returning', now, { resultReview: true }));
}

async function returnUpgrade(adapter: PaymentProviderAdapter, row: ImmediateUpgradeRecord, write: WriteUpgrade, now: Date) {
    const provider = adapter.refunds;
    if (!provider?.createFull || !row.payment) return write(nextPhase(row, 'review', now));
    const claimed = nextPhase(row, 'returning', now);
    await write(claimed);
    try {
        const refund = await provider.createFull({ payment: row.payment, customer: row.terms.customer, operationId: row.id });
        assertProviderReference(adapter.scope, 'refund', refund);
        await write(nextPhase(claimed, 'returning', now, { refund }));
    } catch (error) {
        if (error instanceof BillingBusyError) throw error;
        await write(nextPhase(claimed, 'returning', now, { resultReview: true }));
    }
}

async function applyVerifiedSwitch(db: Db, adapter: PaymentProviderAdapter, user: User, owner: string, row: ImmediateUpgradeRecord, now: Date) {
    const stillPaid = await adapter.immediateUpgradeInvoices!.inspect(row.terms, row.draft!.invoice);
    if (stillPaid.state !== 'paid' || !sameExternalReference(stillPaid.payment, row.payment)) return false;
    await applyUpgrade(db, user, owner, row, now);
    return true;
}

async function advanceUpgrade(db: Db, adapter: PaymentProviderAdapter, user: User, owner: string, erased: boolean, now: Date) {
    let row = user.billingImmediateUpgrade;
    if (!row || !immediateUpgradeInProgress(row)) return;
    const capability = scopedAdapter(adapter, row);
    const write = writeUnderLease(db, erased ? Collections.BILLING_DELETED_ACCOUNTS : Collections.USERS, user, owner);
    const canPay = () => !erased && !row!.cancelRequested && Date.parse(row!.terms.expiresAt) > now.valueOf() && sourceMatches(user, row!, now);
    const hostedExpired = () => Boolean(row!.hostedExpiresAt && Date.parse(row!.hostedExpiresAt) <= +now);
    if (row.phase === 'review') return write(nextPhase(row, 'review', now));
    if (row.phase === 'returning') return checkRefund(adapter, row, write, now);
    if (row.phase === 'drafting') {
        // Draft creation has a stable provider key. Repeating it only finds the original invoice.
        let draft;
        try { draft = await capability.createDraft(row.terms); }
        catch (error) {
            const ref = error instanceof PaymentProviderError ? error.reference : undefined;
            if (ref?.kind !== 'invoice') throw error;
            const invoice = { ...ref, kind: 'invoice' as const };
            assertProviderReference(adapter.scope, 'invoice', invoice);
            return write(nextPhase(row, 'finalizing', now, { draft: { invoice, revision: '' }, cancelRequested: true, resultReview: true }));
        }
        assertProviderReference(adapter.scope, 'invoice', draft.invoice);
        row = nextPhase(row, 'draft', now, { draft });
        await write(row);
    }
    const draft = row.draft;
    if (!draft) return write(nextPhase(row, 'review', now));
    if (row.phase === 'draft' && canPay()) {
        row = nextPhase(row, 'finalizing', now);
        await write(row);
        try {
            const ready = await capability.makePayable(row.terms, draft);
            const link = URL.parse(ready.redirectUrl);
            const expires = Date.parse(ready.expiresAt);
            if (!sameExternalReference(ready.invoice, draft.invoice) || !link || link.protocol !== 'https:' || link.username || link.password
                || !(expires > +now && expires <= Date.parse(row.terms.expiresAt))) {
                throw unavailable('The provider invoice or checkout address changed.');
            }
            await write(nextPhase(row, 'checkout', now, { url: link.href, hostedExpiresAt: ready.expiresAt }));
        } catch (error) {
            if (error instanceof BillingBusyError) throw error;
            // A lost response could have issued a payable invoice. Track it until the provider confirms void or payment.
            await write(nextPhase(row, 'finalizing', now, { cancelRequested: true, resultReview: true }));
        }
        return;
    }
    const observed = await capability.inspect(row.terms, draft.invoice,
        row.phase === 'voiding' && row.voidedAsDraft && !row.payment ? { allowDeletedDraft: true } : undefined);
    if (observed.state === 'void') return write(nextPhase(row, row.payment ? 'review' : 'canceled', now));
    if (observed.state !== 'paid') {
        if (row.phase === 'switching' || row.payment) return write(nextPhase(row, row.phase, now, { resultReview: true }));
        if ((!canPay() || hostedExpired() || row.phase === 'finalizing') && ['draft', 'unpaid'].includes(observed.state)) {
            // The provider rereads ownership and compares the invoice version before a void.
            const { voidedAsDraft: _previous, ...retained } = row;
            const claimed = nextPhase(retained, 'voiding', now, { cancelRequested: true, ...(observed.state === 'draft' ? { voidedAsDraft: true } : {}) });
            await write(claimed);
            const closed = await capability.voidUnpaid(row.terms, draft.invoice);
            if (closed.state === 'void') return write(nextPhase(claimed, 'canceled', now));
            if (closed.state === 'paid') {
                assertProviderReference(adapter.scope, 'payment', closed.payment);
                return write(nextPhase(claimed, 'paid', now, { payment: closed.payment }));
            }
            return;
        }
        return write(nextPhase(row, observed.state === 'pending' && row.phase !== 'voiding' ? 'payment_pending' : row.phase, now,
            { ...(row.phase === 'voiding' ? { resultReview: true } : {}) }));
    }
    assertProviderReference(adapter.scope, 'payment', observed.payment);
    if (row.payment && !sameExternalReference(row.payment, observed.payment)) return write(nextPhase(row, 'review', now));
    if (row.phase === 'switching') {
        const remote = await capability.verifyAppliedSwitch(row.terms);
        const switched = remote && await recoverSwitchedSubscription(adapter, remote, row);
        if (switched && ownsOriginalTerms(user, row) && (erased || user.softDelete?.isDeleted)) return returnUpgrade(adapter, row, write, now);
        if (!erased && switched && canApplyToSource(user, row)) {
            if (!hasUploads(user) && await applyVerifiedSwitch(db, adapter, user, owner, row, now)) return;
            return write(nextPhase(row, 'switching', now, { resultReview: true }));
        }
        return write(nextPhase(row, 'switching', now, { resultReview: true }));
    }
    row = nextPhase(row, 'paid', now, { payment: observed.payment });
    await write(row);
    if (!canPay()) return returnUpgrade(adapter, row, write, now);
    if (hasUploads(user)) return;
    const source = await adapter.recurring!.retrieve(row.terms.subscription);
    if (!remoteMatches(source, row)) return returnUpgrade(adapter, row, write, now);
    row = nextPhase(row, 'switching', now);
    await write(row);
    try {
        const target = await capability.switchPaid(row.terms, draft.invoice, observed.payment);
        if (remoteMatches(target, row, true) && await applyVerifiedSwitch(db, adapter, user, owner, row, now)) return;
    } catch (error) {
        if (error instanceof BillingBusyError) throw error;
        if (error instanceof PaymentProviderError && error.code === 'preflight_failed') return returnUpgrade(adapter, row, write, now);
    }
    await write(nextPhase(row, 'switching', now, { resultReview: true }));
}

async function readOwner(db: Db, subject: string) {
    return await users(db).findOne({ authSubject: subject }) ?? await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne({ authSubject: subject });
}

export async function checkImmediateUpgrade(db: Db, adapter: PaymentProviderAdapter, subject: string, now = new Date()) {
    try {
        await withBillingLease(db, subject, async (user, owner) => {
            const row = user.billingImmediateUpgrade;
            if (!row || !immediateUpgradeInProgress(row)) return;
            scopedAdapter(adapter, row);
            const erased = !await users(db).findOne({ _id: user._id }, { projection: { _id: 1 } });
            try { await advanceUpgrade(db, adapter, user, owner, erased, now); }
            catch (error) {
                if (error instanceof BillingBusyError) throw error;
                const pending = user.billingImmediateUpgrade!;
                await writeUnderLease(db, erased ? Collections.BILLING_DELETED_ACCOUNTS : Collections.USERS, user, owner)(
                    nextPhase(pending, pending.phase, now, { resultReview: true }));
            }
        });
    } catch (error) { if (!(error instanceof BillingBusyError)) throw error; }
    const user = await readOwner(db, subject);
    return user ? readImmediateUpgrade(user) : {};
}

export async function cancelImmediateUpgrade(db: Db, adapter: PaymentProviderAdapter, subject: string, operationId?: string, now = new Date()) {
    await withBillingLease(db, subject, async (user, owner) => {
        const row = user.billingImmediateUpgrade;
        if (operationId && row?.id !== operationId) throw unavailable('The upgrade changed. Refresh billing before cancelling it.');
        if (!row || row.phase === 'canceled') return;
        scopedAdapter(adapter, row);
        if (!canCancel(row)) throw unavailable('The provider is resolving this upgrade. Check its current payment status.');
        const write = writeUnderLease(db, Collections.USERS, user, owner);
        await write(row.phase === 'quoted' ? nextPhase(row, 'canceled', now) : { ...row, cancelRequested: true, nextCheckAt: now });
    });
    return checkImmediateUpgrade(db, adapter, subject, now);
}

export async function processImmediateUpgrades(db: Db, adapter: PaymentProviderAdapter, now = new Date()) {
    const result = { checked: 0, failed: 0 };
    if (!adapter.immediateUpgradeInvoices) return result;
    const started = Date.now();
    const filter: Filter<User> = { 'billingImmediateUpgrade.nextCheckAt': { $lte: now },
        'billingImmediateUpgrade.terms.subscription.provider': adapter.scope.provider,
        'billingImmediateUpgrade.terms.subscription.environment': adapter.scope.environment,
        'billingImmediateUpgrade.terms.subscription.merchantAccount': adapter.scope.merchantAccount };
    for (const name of [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS]) {
        const due = await db.collection<User>(name).find(filter, { projection: { authSubject: 1 } })
            .sort({ 'billingImmediateUpgrade.nextCheckAt': 1, _id: 1 }).limit(4).toArray();
        for (const row of due) {
            if (Date.now() - started > 30_000) return result;
            result.checked++;
            try { await checkImmediateUpgrade(db, adapter, row.authSubject, now); }
            catch { result.failed++; }
        }
    }
    return result;
}

/** A later reversal of the adjustment belongs to the same account even after another upgrade. */
export async function appliedImmediateUpgradeOwner(db: Db, payment: PaymentSnapshot) {
    if (!payment.invoiceReference) return;
    const reference = payment.payment;
    const scope = { provider: reference.provider, environment: reference.environment, merchantAccount: reference.merchantAccount };
    const keys = Object.fromEntries(Object.entries(scope).map(([key, value]) => [`payment.${key}`, value]));
    const match = { ...keys, 'payment.id': reference.id, phase: 'applied' };
    const owns = (row: ImmediateUpgradeRecord | undefined) => row && sameExternalReference(row.payment, payment.payment)
        && sameExternalReference(row.terms.customer, payment.customer) && row.draft?.invoice.id === payment.invoiceReference;
    const userMatch = Object.fromEntries(Object.entries(match).map(([key, value]) => [`billingImmediateUpgrade.${key}`, value]));
    const active = await users(db).findOne(userMatch, { projection: { authSubject: 1, billingImmediateUpgrade: 1 } });
    if (owns(active?.billingImmediateUpgrade)) return active!.authSubject;
    const erased = await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne(userMatch, { projection: { authSubject: 1, billingImmediateUpgrade: 1 } });
    if (owns(erased?.billingImmediateUpgrade)) return erased!.authSubject;
    const archiveMatch = Object.fromEntries(Object.entries(match).map(([key, value]) => [`upgrade.${key}`, value]));
    const archive = await db.collection<{ subject: string; upgrade: ImmediateUpgradeRecord }>(historyCollection).findOne(archiveMatch);
    return owns(archive?.upgrade) ? archive!.subject : undefined;
}

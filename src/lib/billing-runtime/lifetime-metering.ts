import { randomUUID } from 'node:crypto';
import type { Collection, Db, Filter } from 'mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { localServiceCovers, sameExternalReference, type LocalBillingAccount } from '@/lib/billing/local-account';
import { assertProviderReference, PaymentProviderError, type ExternalReference, type MeteredSubscriptionTarget, type PaymentProviderAdapter,
    type PaymentSnapshot, type ProviderScope, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import { retainLocalContractClosure } from './contract-closures';
import { resolveLocalPaymentConnection, type ResolveLocalPaymentConnection } from './local-payment-connection';
import { METERED_USAGE_EVENTS } from './metered-usage-events';
import { verifyLocalMeteredCycle } from './metered-renewal';

const LIFETIME_PRINCIPAL = { currency: 'USD', amountMinor: 0 } as const;
const RECHECK_MS = 5 * 60_000;
type UsageSetup = NonNullable<LocalBillingAccount['lifetimeUsageCheckout']>;
type LifetimeUsage = NonNullable<LocalBillingAccount['lifetimeUsage']>;
type ActiveTarget = Omit<MeteredSubscriptionTarget, 'subscription'>;

function meteringTarget(account: LocalBillingAccount | undefined): ActiveTarget | undefined {
    const offer = account?.lifetimeUsageOffer, usageMeters = account?.terms.usageMeters;
    if (account?.source !== 'lifetime' || !offer || !usageMeters || sameExternalReference(offer, account.offer)) return;
    return { customer: account.customer, offer, usageMeters, interval: 'month', principal: LIFETIME_PRINCIPAL };
}

function setupUrl(url: string, operationId: string) {
    const target = new URL(url);
    target.searchParams.set('lifetimeUsageSetup', operationId);
    return target.href;
}

/** One durable setup intent precedes hosted checkout, including a lost create response. */
export async function startLifetimeMetering(db: Db, subject: string, urls: { success: string; cancel: string },
    resolveConnection: ResolveLocalPaymentConnection = resolveLocalPaymentConnection): Promise<{ operationId: string; url?: string }> {
    const accounts = db.collection<User>(Collections.USERS);
    return withBillingLease(db, subject, async (user, owner) => {
        const account = user.localBilling, target = meteringTarget(account);
        if (!account || !target || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery
            || !localServiceCovers(account) || hasBlockingBillingReview(user.billingReview)) {
            throw new PaymentProviderError('unsupported', 'Lifetime usage setup requires a verified Lifetime account.');
        }
        if (account.lifetimeUsage) throw new PaymentProviderError('unsupported', 'Manage the existing Lifetime usage subscription in Billing & Plans.');
        const prior = account.lifetimeUsageCheckout;
        if (prior) return { operationId: prior.operationId, ...(prior.url ? { url: prior.url } : {}) };

        const { adapter, collectionEnabled } = await resolveConnection(db, account.customer);
        assertProviderReference(adapter.scope, 'customer', account.customer);
        assertProviderReference(adapter.scope, 'offer', target.offer);
        if (!collectionEnabled || !adapter.recurring?.verifyMeteredSubscription || !adapter.recurring.findMeteredSubscription) {
            throw new PaymentProviderError('unsupported', 'Lifetime usage setup is temporarily unavailable.');
        }
        const operationId = randomUUID(), startedAt = new Date();
        const setup: UsageSetup = { operationId, startedAt, nextCheckAt: new Date(+startedAt + RECHECK_MS) };
        const claimed = await accounts.updateOne({ ...billingFence(user, owner), localBilling: account }, {
            $set: { 'localBilling.lifetimeUsageCheckout': setup },
        });
        if (!claimed.matchedCount) throw new BillingBusyError();
        const pending = { ...billingFence(user, owner), 'localBilling.contractId': account.contractId, 'localBilling.lifetimeUsageCheckout.operationId': operationId };
        try {
            const checkout = await adapter.startCheckout({ operationId, purpose: 'subscription', customer: target.customer,
                offer: target.offer, price: target.principal, interval: target.interval, usageMeters: target.usageMeters,
                returnUrl: setupUrl(urls.success, operationId), cancelUrl: setupUrl(urls.cancel, operationId) });
            assertProviderReference(adapter.scope, 'checkout', checkout.checkout);
            const saved = await accounts.updateOne(pending, {
                $set: { 'localBilling.lifetimeUsageCheckout.checkout': checkout.checkout, 'localBilling.lifetimeUsageCheckout.url': checkout.redirectUrl },
            });
            return { operationId, ...(saved.matchedCount ? { url: checkout.redirectUrl } : {}) };
        } catch (error) {
            if (error instanceof PaymentProviderError && error.reference?.kind === 'checkout') {
                assertProviderReference(adapter.scope, 'checkout', error.reference);
                await accounts.updateOne(pending, { $set: { 'localBilling.lifetimeUsageCheckout.checkout': error.reference } });
            } else if (error instanceof PaymentProviderError && ['invalid_request', 'unsupported', 'preflight_failed'].includes(error.code)) {
                await accounts.updateOne(pending, { $unset: { 'localBilling.lifetimeUsageCheckout': '' } });
                throw error;
            }
            return { operationId };
        }
    });
}

function providerScope(field: string, scope: ProviderScope) {
    return { [`${field}.provider`]: scope.provider, [`${field}.merchantAccount`]: scope.merchantAccount, [`${field}.environment`]: scope.environment };
}

async function findLifetimeAccount(db: Db, filter: Filter<User>) {
    for (const name of [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS]) {
        const accounts = db.collection<User>(name);
        const matches = await accounts.find({ 'localBilling.source': 'lifetime', ...filter }).limit(2).toArray();
        if (matches.length > 1) throw new Error('Lifetime usage has multiple matching accounts.');
        if (matches[0]) return { accounts, user: matches[0], erased: name === Collections.BILLING_DELETED_ACCOUNTS };
    }
}

function activePeriod(snapshot: SubscriptionSnapshot) {
    const start = new Date(snapshot.currentPeriodStartsAt || ''), end = new Date(snapshot.nextBillingAt);
    if (snapshot.status === 'active' && snapshot.interval === 'month' && Number.isFinite(+start) && Number.isFinite(+end) && start < end) {
        return { start, end };
    }
}

async function advanceUnusedPeriod(db: Db, accounts: Collection<User>, user: User, adapter: PaymentProviderAdapter,
    target: ActiveTarget, period: { start: Date; end: Date }, now: Date) {
    const verify = adapter.recurring?.verifyZeroMeteredRenewal;
    const account = user.localBilling!, usage = account.lifetimeUsage!, ledger = user.billingAccount;
    if (!verify || user.softDelete?.isDeleted || usage.status === 'payment_due' || +period.start !== +usage.currentPeriodEnd || period.start > now) return false;
    const previousStart = usage.currentPeriodStart.toISOString(), previousEnd = usage.currentPeriodEnd.toISOString();
    if (Object.values(ledger?.meteredUsageEvents ?? {}).some(event => event.contractId === account.contractId
        && event.timestamp >= previousStart && event.timestamp < previousEnd)) return false;
    const local = ledger?.localUsage;
    if (local && (Object.values(local.audio).some(item => item.state === 'reserved' && item.quantity > 0 && item.acceptedAt < usage.currentPeriodEnd
        && local.periods[item.periodId]?.contractId === account.contractId)
        || Object.values(local.uploads).some(item => {
            const accepted = local.periods[item.acceptedPeriodId];
            return accepted?.contractId === account.contractId && accepted.start < usage.currentPeriodEnd;
        }))) return false;
    if (await db.collection(METERED_USAGE_EVENTS).findOne({ 'event.subject': user.authSubject, 'event.contractId': account.contractId,
        'event.timestamp': { $gte: previousStart, $lt: previousEnd } }, { projection: { _id: 1 } })) return false;
    const confirmed = await verify({ ...target, subscription: usage.subscription, startsAt: period.start.toISOString(), endsAt: period.end.toISOString(),
        usageStartsAt: previousStart, usageEndsAt: previousEnd });
    if (!confirmed || !sameExternalReference(confirmed.subscription, usage.subscription)
        || !sameExternalReference(confirmed.customer, target.customer) || !sameExternalReference(confirmed.offer, target.offer)
        || Date.parse(confirmed.currentPeriodStartsAt ?? '') !== +period.start || Date.parse(confirmed.nextBillingAt) !== +period.end) return false;
    const next: LifetimeUsage = { subscription: usage.subscription, currentPeriodStart: period.start, currentPeriodEnd: period.end,
        cancelAtPeriodEnd: confirmed.cancelAtPeriodEnd, status: 'active', nextCheckAt: period.end };
    const saved = await accounts.updateOne({ _id: user._id, localBilling: account,
        'billingAccount.revision': ledger?.revision ?? { $exists: false }, 'softDelete.isDeleted': { $ne: true } }, {
        $set: { 'localBilling.lifetimeUsage': next },
    });
    if (!saved.matchedCount) throw new BillingBusyError();
    return true;
}

async function applySetup(db: Db, accounts: Collection<User>, user: User, snapshot: SubscriptionSnapshot, erased = false) {
    const account = user.localBilling, target = meteringTarget(account);
    const period = activePeriod(snapshot);
    if (!account?.lifetimeUsageCheckout || account.lifetimeUsage || !target || !period
        || !sameExternalReference(snapshot.customer, target.customer) || !sameExternalReference(snapshot.offer, target.offer)) return false;
    const deleting = erased || user.softDelete?.isDeleted;
    if (deleting) await retainLocalContractClosure(db, snapshot.subscription, target.customer);
    const usage: LifetimeUsage = { subscription: snapshot.subscription, currentPeriodStart: period.start, currentPeriodEnd: period.end,
        status: 'active', cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd, nextCheckAt: period.end };
    const enable = !deleting && !user.disabled && !user.teamInvitationPending && !user.billingRecovery && localServiceCovers(account)
        && !hasBlockingBillingReview(user.billingReview);
    const result = await accounts.updateOne({ _id: user._id, localBilling: account,
        disabled: user.disabled ?? { $exists: false }, 'softDelete.isDeleted': user.softDelete?.isDeleted ?? { $exists: false },
        billingReview: user.billingReview ?? { $exists: false }, billingRecovery: user.billingRecovery ?? { $exists: false } }, {
        $set: { 'localBilling.lifetimeUsage': usage, 'localBilling.usageAnchorAt': period.start,
            ...(enable ? { 'billingSettings.allowOverage': true } : {}) },
        $unset: { 'localBilling.lifetimeUsageCheckout': '' },
    });
    return Boolean(result.matchedCount);
}

/** Only an exact, provider-read subscription may activate or suspend the Lifetime usage sidecar. */
export async function reconcileLifetimeMetering(db: Db, adapter: PaymentProviderAdapter, subscription: ExternalReference<'subscription'>) {
    const recurring = adapter.recurring;
    if (!recurring?.verifyMeteredSubscription) return false;
    assertProviderReference(adapter.scope, 'subscription', subscription);
    const field = 'localBilling.lifetimeUsage.subscription';
    const known = await findLifetimeAccount(db, { ...providerScope(field, adapter.scope), [`${field}.id`]: subscription.id });
    const snapshot = await recurring.retrieve(subscription);
    if (!sameExternalReference(snapshot.subscription, subscription)) throw new Error('The provider returned a different Lifetime usage subscription.');
    if (!known) {
        const customer = 'localBilling.customer', offer = 'localBilling.lifetimeUsageOffer';
        const pending = await findLifetimeAccount(db, { ...providerScope(customer, adapter.scope), [`${customer}.id`]: snapshot.customer.id,
            [`${offer}.id`]: snapshot.offer.id, 'localBilling.lifetimeUsageCheckout.operationId': { $exists: true } });
        const account = pending?.user.localBilling, target = meteringTarget(account), setup = account?.lifetimeUsageCheckout;
        if (!pending || !target || !setup) return false;
        const matching = await recurring.verifyMeteredSubscription({ ...target, subscription, operationId: setup.operationId });
        if (matching) await applySetup(db, pending.accounts, pending.user, matching, pending.erased);
        return true;
    }

    const { accounts, user } = known;
    const account = user.localBilling!, target = meteringTarget(account), usage = account.lifetimeUsage!;
    if (!target || !sameExternalReference(snapshot.customer, target.customer) || !sameExternalReference(snapshot.offer, target.offer)) {
        throw new Error('The provider Lifetime usage subscription does not match the saved contract.');
    }
    if (known.erased || user.softDelete?.isDeleted) await retainLocalContractClosure(db, subscription, target.customer);
    const now = new Date(), period = activePeriod(snapshot);
    let status = snapshot.status;
    if (status === 'active' && (!period || +period.start !== +usage.currentPeriodStart || +period.end !== +usage.currentPeriodEnd)) {
        if (period && !known.erased && await advanceUnusedPeriod(db, accounts, user, adapter, target, period, now)) return true;
        // An advanced active provider subscription alone is not evidence that its prior usage invoice settled.
        status = now < usage.currentPeriodEnd ? usage.status : 'pending';
    } else if (status === 'active' && usage.status === 'payment_due' && usage.payment) {
        const payment = await adapter.retrievePayment(usage.payment);
        if (!sameExternalReference(payment.payment, usage.payment) || !sameExternalReference(payment.customer, target.customer)
            || payment.status !== 'succeeded' || payment.reversals !== 'none') status = 'payment_due';
    }
    const nextCheckAt = status === 'active' && now < usage.currentPeriodEnd ? usage.currentPeriodEnd : new Date(+now + RECHECK_MS);
    await accounts.updateOne({ _id: user._id, localBilling: account }, {
        $set: { 'localBilling.lifetimeUsage.status': status, 'localBilling.lifetimeUsage.cancelAtPeriodEnd': snapshot.cancelAtPeriodEnd,
            ...(status === 'ended' ? {} : { 'localBilling.lifetimeUsage.nextCheckAt': nextCheckAt }) },
        ...(status === 'ended' ? { $unset: { 'localBilling.lifetimeUsage.nextCheckAt': '' } } : {}),
    });
    return true;
}

/** Apply one contiguous provider invoice while keeping the Lifetime purchase separate. */
export async function reconcileLifetimeMeteringPayment(db: Db, adapter: PaymentProviderAdapter, payment: PaymentSnapshot) {
    const subscription = payment.subscription ?? payment.servicePeriods[0]?.subscription;
    if (!subscription || !adapter.recurring?.verifyMeteredRenewal) return false;
    assertProviderReference(adapter.scope, 'subscription', subscription);
    assertProviderReference(adapter.scope, 'payment', payment.payment);
    const field = 'localBilling.lifetimeUsage.subscription';
    const match = await findLifetimeAccount(db, { ...providerScope(field, adapter.scope), [`${field}.id`]: subscription.id });
    if (!match) return false;
    const { accounts, user } = match;
    const account = user.localBilling!, target = meteringTarget(account), usage = account.lifetimeUsage!;
    if (!target || !sameExternalReference(payment.customer, target.customer)) throw new Error('Lifetime usage payment owner mismatch.');
    if (sameExternalReference(usage.payment, payment.payment)) {
        if (payment.status !== 'succeeded' || payment.reversals !== 'none') {
            await accounts.updateOne({ _id: user._id, localBilling: account }, { $set: { 'localBilling.lifetimeUsage.status': 'payment_due' } });
        }
        return true;
    }
    const [period] = payment.servicePeriods;
    const start = new Date(period?.startsAt ?? ''), end = new Date(period?.endsAt ?? ''), now = new Date();
    if (payment.kind !== 'renewal' || payment.status !== 'succeeded' || payment.reversals !== 'none' || payment.servicePeriods.length !== 1
        || !sameExternalReference(period?.subscription, subscription) || +start !== +usage.currentPeriodEnd || !(end > start) || start > now) return true;
    const verified = await adapter.recurring.verifyMeteredRenewal({ ...target, subscription, startsAt: start.toISOString(), endsAt: end.toISOString(),
        usageStartsAt: usage.currentPeriodStart.toISOString(), usageEndsAt: usage.currentPeriodEnd.toISOString() }, payment);
    if (!verified || !await verifyLocalMeteredCycle(db, user, usage.currentPeriodStart, usage.currentPeriodEnd, verified.quantities)) {
        throw new Error('Lifetime usage renewal needs matching provider and delivery evidence.');
    }
    const result = await accounts.updateOne({ _id: user._id, localBilling: account,
        'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false } }, { $set: {
        'localBilling.lifetimeUsage': { ...usage, payment: payment.payment, status: 'active', currentPeriodStart: start, currentPeriodEnd: end, nextCheckAt: end },
    } });
    if (!result.matchedCount) throw new BillingBusyError();
    return true;
}

/** Recover checkout responses, missed lifecycle webhooks, and due payments without submitting a second setup. */
export async function sweepLifetimeMetering(db: Db, adapter: PaymentProviderAdapter, limit = 8) {
    const result = { checked: 0, failed: 0 };
    const recurring = adapter.recurring;
    if (!recurring?.findMeteredSubscription) return result;
    const now = new Date();
    for (const name of [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS]) {
        const accounts = db.collection<User>(name), erased = name === Collections.BILLING_DELETED_ACCOUNTS;
        const customerScope = providerScope('localBilling.customer', adapter.scope);
        const pending = await accounts.find({ ...customerScope, 'localBilling.terms.postpaid': { $ne: true },
            'localBilling.lifetimeUsageCheckout.nextCheckAt': { $lte: now } })
            .sort({ 'localBilling.lifetimeUsageCheckout.nextCheckAt': 1, _id: 1 }).limit(limit).toArray();
        for (const user of pending) {
            const account = user.localBilling!, setup = account.lifetimeUsageCheckout!, target = meteringTarget(account);
            if (!target) continue;
            try {
                // A lost create can remain open for reconciliation. Back off old operations without authorizing another charge.
                const age = +now - +setup.startedAt;
                const nextCheckAt = new Date(+now + (age > 86_400_000 ? 60 * 60_000 : RECHECK_MS));
                const proposed = { ...account, lifetimeUsageCheckout: { ...setup, nextCheckAt } };
                const claim = await accounts.updateOne({ _id: user._id, localBilling: account }, { $set: { 'localBilling.lifetimeUsageCheckout.nextCheckAt': nextCheckAt } });
                if (!claim.matchedCount) continue;
                result.checked++;
                const remote = await recurring.findMeteredSubscription({ ...target, operationId: setup.operationId });
                if (remote) await applySetup(db, accounts, { ...user, localBilling: proposed }, remote, erased);
                else if (setup.checkout && (await adapter.retrieveCheckout(setup.checkout)).closedWithoutPayment) {
                    await accounts.updateOne({ _id: user._id, localBilling: proposed }, { $unset: { 'localBilling.lifetimeUsageCheckout': '' } });
                }
            } catch { result.failed++; }
        }
        const due = await accounts.find({ ...customerScope, 'localBilling.lifetimeUsage.nextCheckAt': { $lte: now }, 'localBilling.lifetimeUsage.status': { $ne: 'ended' } })
            .sort({ 'localBilling.lifetimeUsage.nextCheckAt': 1, _id: 1 }).limit(limit).toArray();
        for (const user of due) {
            const account = user.localBilling!, usage = account.lifetimeUsage!;
            try {
                const claim = await accounts.updateOne({ _id: user._id, localBilling: account }, {
                    $set: { 'localBilling.lifetimeUsage.nextCheckAt': new Date(+now + RECHECK_MS) },
                });
                if (!claim.matchedCount) continue;
                result.checked++;
                await reconcileLifetimeMetering(db, adapter, usage.subscription);
                if (!erased && adapter.paymentHistory && now >= usage.currentPeriodEnd) {
                    const history = await adapter.paymentHistory.list({ customer: account.customer, subscription: usage.subscription,
                        status: 'succeeded', since: new Date(+usage.currentPeriodEnd - 86_400_000), limit: 10 });
                    const evidence = await Promise.all(history.payments.map(payment => adapter.retrievePayment(payment)));
                    evidence.sort((left, right) => (left.servicePeriods[0]?.startsAt ?? '').localeCompare(right.servicePeriods[0]?.startsAt ?? ''));
                    for (const payment of evidence) await reconcileLifetimeMeteringPayment(db, adapter, payment);
                }
            } catch { result.failed++; }
        }
    }
    return result;
}

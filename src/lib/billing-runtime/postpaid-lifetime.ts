import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Collection, Db, Filter } from 'mongodb';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { localServiceCovers, sameExternalReference, type LocalBillingAccount } from '@/lib/billing/local-account';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';
import { PaymentProviderError, assertProviderReference, type ExternalReference, type PaymentProviderAdapter,
    type PostpaidAuthorizationSnapshot } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { getBillingAccount } from './account-ledger';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import { resolveLocalPaymentConnection } from './local-payment-connection';

const RECHECK_MS = 5 * 60_000;
const REVIEW_AFTER_MS = 25 * 60 * 60_000;
const setupField = 'localBilling.lifetimeUsageCheckout' as const;
const settlementAccounts = [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS] as const;

function returnUrl(url: string, operationId: string) {
    const target = new URL(url);
    target.searchParams.set('lifetimeUsageSetup', operationId);
    return target.href;
}

export async function startPostpaidLifetimeSetup(db: Db, subject: string, urls: { success: string; cancel: string }) {
    const users = db.collection<User>(Collections.USERS);
    return withBillingLease(db, subject, async (user, owner) => {
        const account = user.localBilling;
        const offer = account?.lifetimeUsageOffer;
        if (!account?.terms.postpaid || account.source !== 'lifetime' || !offer || !localServiceCovers(account)
            || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery
            || hasBlockingBillingReview(user.billingReview) || user.billingAccount?.postpaidUsage) {
            throw new PaymentProviderError('unsupported', 'A verified Lifetime purchase is required for usage setup.');
        }
        const prior = account.lifetimeUsageCheckout;
        if (prior) return { operationId: prior.operationId, ...(prior.url && !prior.reviewRequired ? { url: prior.url } : {}) };
        const { adapter, collectionEnabled } = await resolveLocalPaymentConnection(db, account.customer);
        if (!collectionEnabled || !adapter.postpaid) throw new PaymentProviderError('unsupported', 'Lifetime usage setup is paused.');
        assertProviderReference(adapter.scope, 'customer', account.customer);
        assertProviderReference(adapter.scope, 'offer', offer);
        const operationId = randomUUID(), startedAt = new Date();
        const lease = billingFence(user, owner);
        const saved = await users.updateOne({ ...lease, localBilling: account }, {
            $set: { [setupField]: { operationId, startedAt, nextCheckAt: new Date(+startedAt + RECHECK_MS) } },
        });
        if (!saved.matchedCount) throw new BillingBusyError();
        const pending = { ...lease, 'localBilling.contractId': account.contractId, [`${setupField}.operationId`]: operationId };
        try {
            const checkout = await adapter.postpaid.startCheckout({ operationId, customer: account.customer, offer,
                price: { currency: 'USD', amountMinor: 0 }, interval: 'month', mandateOnly: true,
                returnUrl: returnUrl(urls.success, operationId), cancelUrl: returnUrl(urls.cancel, operationId) });
            assertProviderReference(adapter.scope, 'checkout', checkout.checkout);
            const result = await users.updateOne(pending, { $set: { [`${setupField}.checkout`]: checkout.checkout, [`${setupField}.url`]: checkout.redirectUrl } });
            return { operationId, ...(result.matchedCount ? { url: checkout.redirectUrl } : {}) };
        } catch (error) {
            if (error instanceof PaymentProviderError && error.reference?.kind === 'checkout') {
                const checkout = { ...error.reference, kind: 'checkout' as const };
                assertProviderReference(adapter.scope, 'checkout', checkout);
                await users.updateOne(pending, { $set: { [`${setupField}.checkout`]: checkout } });
            } else if (error instanceof PaymentProviderError && ['invalid_request', 'unsupported', 'preflight_failed'].includes(error.code)) {
                await users.updateOne(pending, { $unset: { [setupField]: '' } });
                throw error;
            }
            return { operationId };
        }
    });
}

function scopeFilter(adapter: PaymentProviderAdapter): Filter<User> {
    return { 'localBilling.customer.provider': adapter.scope.provider, 'localBilling.customer.merchantAccount': adapter.scope.merchantAccount,
        'localBilling.customer.environment': adapter.scope.environment, 'localBilling.terms.postpaid': true };
}

async function activateSetup(accounts: Collection<User>, user: User, remote: PostpaidAuthorizationSnapshot, erased: boolean, now: Date) {
    const account = user.localBilling, setup = account?.lifetimeUsageCheckout;
    if (!account?.terms.postpaid || account.source !== 'lifetime' || !setup || user.billingAccount?.postpaidUsage
        || remote.status !== 'ready' || !remote.hasPaymentMethod || remote.operationId !== setup.operationId
        || !sameExternalReference(account.customer, remote.customer) || !sameExternalReference(account.lifetimeUsageOffer, remote.offer)) return;
    const start = new Date(remote.createdAt ?? '');
    if (!Number.isFinite(+start) || +start < +setup.startedAt - 60_000 || +start > +now + 60_000) {
        throw new Error('The Lifetime payment authorization has an unverified start date.');
    }
    const remains = getBillingAccount(user);
    const state = createPostpaidUsage({ contractId: account.contractId, customer: account.customer, authorization: remote.authorization,
        offer: remote.offer, purchaseOperationId: setup.operationId, baseMinor: 0, cycle: { start, end: utcMonthBoundary(start, 1) } });
    const deleting = erased || user.softDelete?.isDeleted;
    if (deleting) state.nextCheckAt = now;
    const consent = !deleting && !user.disabled && !user.teamInvitationPending && !user.billingRecovery
        && localServiceCovers(account) && !hasBlockingBillingReview(user.billingReview);
    const result = await accounts.updateOne({ _id: user._id, localBilling: account,
        'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
        'softDelete.isDeleted': user.softDelete?.isDeleted ?? { $exists: false },
        disabled: user.disabled ?? { $exists: false }, teamInvitationPending: user.teamInvitationPending ?? { $exists: false },
        billingReview: user.billingReview ?? { $exists: false }, billingRecovery: user.billingRecovery ?? { $exists: false } }, {
        $set: { billingAccount: { ...remains, postpaidUsage: state, revision: remains.revision + 1 }, 'localBilling.usageAnchorAt': start,
            ...(consent ? { 'billingSettings.allowOverage': true } : {}) },
        $unset: { [setupField]: '' },
    });
    if (!result.matchedCount) throw new BillingBusyError();
}

/** A provider event is only a wake-up. The saved account intent and scoped read authorize activation. */
export async function reconcilePostpaidAuthorization(db: Db, adapter: PaymentProviderAdapter, authorization: ExternalReference<'authorization'>) {
    if (!adapter.postpaid) return false;
    assertProviderReference(adapter.scope, 'authorization', authorization);
    const remote = await adapter.postpaid.retrieveAuthorization(authorization);
    if (!remote.operationId || !sameExternalReference(authorization, remote.authorization)) return false;
    const filter = { ...scopeFilter(adapter), 'localBilling.source': 'lifetime' as const,
        'localBilling.customer.id': remote.customer.id, [`${setupField}.operationId`]: remote.operationId };
    for (const collection of settlementAccounts) {
        const rows = db.collection<User>(collection), user = await rows.findOne(filter);
        if (!user) continue;
        await activateSetup(rows, user, remote, collection === Collections.BILLING_DELETED_ACCOUNTS, new Date());
        return true;
    }
    return false;
}

async function recoverKnownSetup(adapter: PaymentProviderAdapter, account: LocalBillingAccount, now: Date, matching?: PostpaidAuthorizationSnapshot):
    Promise<{ closed?: true; consumed?: true; review?: true; url?: string }> {
    const setup = account.lifetimeUsageCheckout;
    if (!setup?.checkout || !adapter.postpaid) return {};
    const checkout = await adapter.retrieveCheckout(setup.checkout);
    if (!sameExternalReference(checkout.checkout, setup.checkout)) return { review: true };
    if (!checkout.payment) return !matching && checkout.closedWithoutPayment ? { closed: true } : {};
    assertProviderReference(adapter.scope, 'payment', checkout.payment);
    const payment = await adapter.retrievePayment(checkout.payment);
    if (!sameExternalReference(payment.payment, checkout.payment) || !sameExternalReference(payment.checkout, checkout.checkout)
        || !sameExternalReference(payment.customer, account.customer) || payment.kind !== 'authorization' || !payment.authorization
        || payment.postpaidCorrelation?.operationId !== setup.operationId || payment.postpaidCorrelation.purpose !== 'setup'
        || payment.total.currency !== 'USD' || payment.total.amountMinor !== 0 || (payment.taxMinor ?? 0) !== 0 || (payment.netMinor ?? 0) !== 0
        || payment.reversals !== 'none' || payment.servicePeriods.length || (payment.products.length && (payment.products.length !== 1
            || payment.products[0].quantity !== 1 || !sameExternalReference(payment.products[0].offer, account.lifetimeUsageOffer)))) {
        return { review: true };
    }
    assertProviderReference(adapter.scope, 'authorization', payment.authorization);
    const remote = matching ?? await adapter.postpaid.retrieveAuthorization(payment.authorization);
    if (!sameExternalReference(remote.authorization, payment.authorization) || !sameExternalReference(remote.customer, account.customer)
        || !sameExternalReference(remote.offer, account.lifetimeUsageOffer) || remote.operationId !== setup.operationId) {
        return { review: true };
    }
    if (checkout.status !== payment.status || !['action_required', 'failed', 'canceled'].includes(payment.status)) return { consumed: true };
    if (payment.customerActionUrl && !remote.terminal) return { consumed: true, url: payment.customerActionUrl };
    // The hosted session is single-use. A terminal payment alone is insufficient
    // while a separate provider action link or an active authorization remains.
    if (payment.status !== 'action_required' && remote.terminal && payment.postpaidSetupNoContinuation
        && Date.parse(checkout.expiresAt ?? '') <= +now) return { closed: true };
    return { consumed: true };
}

export async function sweepPostpaidLifetimeSetup(db: Db, adapter: PaymentProviderAdapter, now = new Date(), limit = 8) {
    const api = adapter.postpaid, result = { checked: 0, failed: 0 };
    if (!api) return result;
    for (const collection of settlementAccounts) {
        const rows = db.collection<User>(collection);
        const candidates = await rows.find({ ...scopeFilter(adapter), [`${setupField}.nextCheckAt`]: { $lte: now } })
            .sort({ [`${setupField}.nextCheckAt`]: 1, _id: 1 }).limit(limit).toArray();
        for (const user of candidates) {
            result.checked++;
            const account = user.localBilling!, setup = account.lifetimeUsageCheckout!;
            const aged = +now - +setup.startedAt >= REVIEW_AFTER_MS;
            const nextCheckAt = new Date(+now + (aged ? 60 * 60_000 : RECHECK_MS));
            const claimed = await rows.updateOne({ _id: user._id, localBilling: account }, { $set: { [`${setupField}.nextCheckAt`]: nextCheckAt } });
            if (!claimed.matchedCount) continue;
            const claimedAccount = { ...account, lifetimeUsageCheckout: { ...setup, nextCheckAt } };
            const filter = { _id: user._id, localBilling: claimedAccount };
            try {
                let matching: PostpaidAuthorizationSnapshot | undefined;
                let page: number | undefined = 0;
                for (let checked = 0; page !== undefined && checked < 3; checked++) {
                    const found: Awaited<ReturnType<typeof api.listAuthorizations>> = await api.listAuthorizations(account.customer, setup.startedAt, 12, page);
                    for (const reference of found.authorizations) {
                        const remote = await api.retrieveAuthorization(reference);
                        if (!sameExternalReference(reference, remote.authorization) || !sameExternalReference(account.customer, remote.customer)) {
                            throw new Error('The provider returned another payment authorization.');
                        }
                        if (remote.operationId !== setup.operationId || !sameExternalReference(account.lifetimeUsageOffer, remote.offer)) continue;
                        if (matching && !sameExternalReference(matching.authorization, remote.authorization)) throw new Error('Multiple Lifetime authorizations require review.');
                        matching = remote;
                    }
                    if (found.nextPage !== undefined && found.nextPage !== page + 1) throw new Error('The authorization history changed.');
                    page = found.nextPage;
                }
                if (page !== undefined) throw new Error('The Lifetime authorization could not be uniquely verified.');
                if (matching?.status === 'ready' && matching.hasPaymentMethod) {
                    await activateSetup(rows, { ...user, localBilling: claimedAccount }, matching, collection === Collections.BILLING_DELETED_ACCOUNTS, now);
                    continue;
                }
                const recovery = await recoverKnownSetup(adapter, account, now, matching);
                if (recovery.closed) await rows.updateOne(filter, { $unset: { [setupField]: '' } });
                else if (recovery.url && collection === Collections.USERS && !user.softDelete?.isDeleted) {
                    await rows.updateOne(filter, { $set: { [`${setupField}.url`]: recovery.url }, $unset: { [`${setupField}.reviewRequired`]: '' } });
                } else if ((aged || recovery.review) && !setup.reviewRequired) {
                    await rows.updateOne(filter, { $set: { [`${setupField}.reviewRequired`]: true }, $unset: { [`${setupField}.url`]: '' } });
                } else if (recovery.consumed && setup.url) await rows.updateOne(filter, { $unset: { [`${setupField}.url`]: '' } });
            } catch { result.failed++; }
        }
    }
    return result;
}

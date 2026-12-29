import 'server-only';
import type { UsagePreferences } from '../../../shared/postpaid-terms';
import { randomUUID } from 'node:crypto';
import type { Collection, Db, Filter } from 'mongodb';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { localServiceCovers, sameExternalReference, type LocalBillingAccount } from '@/lib/billing/local-account';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';
import { checkStorageConsent } from '@/lib/billing/storage-preview';
import { parseUsagePreferences } from '@/lib/billing/usage-preferences';
import { PaymentProviderError, assertProviderReference, type ExternalReference, type PaymentProviderAdapter,
    type PostpaidAuthorizationSnapshot } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { getBillingAccount } from './account-ledger';
import { BillingBusyError, billingFence, withBillingLease } from './account-lock';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from './dodo-config';
import { verifiedFounderIdentity } from './founder-sales';

const RECHECK_MS = 5 * 60_000;
const REVIEW_AFTER_MS = 25 * 60 * 60_000;
const setupField = 'localBilling.lifetimeUsageCheckout' as const;
const settlementAccounts = [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS] as const;

function returnUrl(url: string, operationId: string) {
    const target = new URL(url);
    target.searchParams.set('lifetimeUsageSetup', operationId);
    return target.href;
}

export async function startPostpaidLifetimeSetup(db: Db, subject: string, urls: { success: string; cancel: string },
    usage: UsagePreferences, readRuntime = loadConfiguredDodoRuntime, storageQuoteId?: unknown) {
    const users = db.collection<User>(Collections.USERS);
    return withBillingLease(db, subject, async (user, owner) => {
        const account = user.localBilling;
        const offer = account?.lifetimeUsageOffer;
        if (!account?.terms.postpaid || account.source !== 'lifetime' || !offer || !localServiceCovers(account)
            || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery || user.storageRecovery?.removingAt
            || hasBlockingBillingReview(user.billingReview) || user.billingAccount?.postpaidUsage) {
            throw new PaymentProviderError('unsupported', 'Verified Lifetime access is required for usage setup.');
        }
        if (!parseUsagePreferences(usage) || !(usage.storage || usage.transcription)) {
            throw new PaymentProviderError('invalid_request', 'Select paid usage and confirm a monthly limit before setup.');
        }
        if (!account.customer && (!account.feeWaiver || !await verifiedFounderIdentity(db, user))) {
            throw new PaymentProviderError('unsupported', 'Verify this account before setting up paid usage.');
        }
        const prior = account.lifetimeUsageCheckout;
        if (prior && (prior.usage.storage !== usage.storage || prior.usage.transcription !== usage.transcription
            || prior.usage.monthlyLimitMinor !== usage.monthlyLimitMinor)) {
            throw new PaymentProviderError('unsupported', 'A setup with different usage settings is pending. Finish or close it before changing your limits.');
        }
        const runtime = await readRuntime(db);
        assertConfiguredDodoScope(runtime, account.customer ?? account.offer);
        const { adapter } = runtime;
        if (runtime.collectionStatus !== 'ready' || !adapter.postpaid) throw new PaymentProviderError('unsupported', 'Lifetime usage setup is paused.');
        if (account.customer) assertProviderReference(adapter.scope, 'customer', account.customer);
        assertProviderReference(adapter.scope, 'offer', offer);
        if (prior) return { operationId: prior.operationId, ...(prior.url && !prior.reviewRequired ? { url: prior.url } : {}) };
        const operationId = randomUUID(), startedAt = new Date();
        checkStorageConsent(user, usage, storageQuoteId, startedAt);
        const founderBinding = !account.customer ? { founderSetupId: randomUUID() } : {};
        const lease = billingFence(user, owner);
        const saved = await users.updateOne({ ...lease, localBilling: account, email: user.email, authSubject: user.authSubject,
            storageUsed: user.storageUsed ?? { $exists: false },
            billingReview: user.billingReview ?? { $exists: false }, teamInvitationPending: { $ne: true },
            billingRecovery: { $exists: false }, 'billingAccount.postpaidUsage': { $exists: false } }, {
            $set: { [setupField]: { operationId, ...founderBinding, usage, confirmedStorageBytes: user.storageUsed || 0, startedAt, nextCheckAt: new Date(+startedAt + RECHECK_MS) } },
        });
        if (!saved.matchedCount) throw new BillingBusyError();
        const pending = { ...lease, 'localBilling.contractId': account.contractId, [`${setupField}.operationId`]: operationId };
        try {
            const checkout = await adapter.postpaid.startCheckout({ operationId, ...founderBinding,
                customer: account.customer ?? { email: user.email, name: user.name || undefined }, offer,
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
    return { 'localBilling.terms.postpaid': true, $or: [
        { 'localBilling.customer.provider': adapter.scope.provider, 'localBilling.customer.merchantAccount': adapter.scope.merchantAccount,
            'localBilling.customer.environment': adapter.scope.environment },
        { 'localBilling.customer': { $exists: false }, 'localBilling.feeWaiver.amountMinor': 20_000,
            'localBilling.lifetimeUsageOffer.provider': adapter.scope.provider,
            'localBilling.lifetimeUsageOffer.merchantAccount': adapter.scope.merchantAccount,
            'localBilling.lifetimeUsageOffer.environment': adapter.scope.environment },
    ] };
}

async function activateSetup(accounts: Collection<User>, user: User, remote: PostpaidAuthorizationSnapshot, erased: boolean, now: Date,
    verifiedNewCustomer = false) {
    const account = user.localBilling, setup = account?.lifetimeUsageCheckout;
    if (!account?.terms.postpaid || account.source !== 'lifetime' || !setup || user.billingAccount?.postpaidUsage
        || remote.status !== 'ready' || !remote.hasPaymentMethod || remote.operationId !== setup.operationId
        || !sameExternalReference(account.lifetimeUsageOffer, remote.offer)) return;
    if (!parseUsagePreferences(setup.usage) || !(setup.usage.storage || setup.usage.transcription)
        || !Number.isSafeInteger(setup.confirmedStorageBytes) || setup.confirmedStorageBytes < 0) return;
    if (account.customer ? !sameExternalReference(account.customer, remote.customer) : !account.feeWaiver || !verifiedNewCustomer) return;
    const start = new Date(remote.createdAt ?? '');
    if (!Number.isFinite(+start) || +start < +setup.startedAt - 60_000 || +start > +now + 60_000) {
        throw new Error('The Lifetime payment authorization has an unverified start date.');
    }
    const remains = getBillingAccount(user);
    const state = createPostpaidUsage({ contractId: account.contractId, customer: remote.customer, authorization: remote.authorization,
        offer: remote.offer, purchaseOperationId: setup.operationId, usagePlan: 'lifetime', baseMinor: 0, cycle: { start, end: utcMonthBoundary(start, 1) } });
    const deleting = erased || user.softDelete?.isDeleted;
    if (deleting) state.nextCheckAt = now;
    const consent = !deleting && !user.disabled && !user.teamInvitationPending && !user.billingRecovery
        && (!setup.usage.storage || user.storageUsed <= setup.confirmedStorageBytes)
        && localServiceCovers(account) && !hasBlockingBillingReview(user.billingReview);
    const result = await accounts.updateOne({ _id: user._id, localBilling: account,
        storageUsed: user.storageUsed ?? { $exists: false },
        'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false },
        'softDelete.isDeleted': user.softDelete?.isDeleted ?? { $exists: false },
        disabled: user.disabled ?? { $exists: false }, teamInvitationPending: user.teamInvitationPending ?? { $exists: false },
        billingReview: user.billingReview ?? { $exists: false }, billingRecovery: user.billingRecovery ?? { $exists: false } }, {
        $set: { billingAccount: { ...remains, postpaidUsage: state, revision: remains.revision + 1 }, 'localBilling.usageAnchorAt': start,
            ...(!account.customer ? { 'localBilling.customer': remote.customer } : {}),
            ...(consent ? { billingSettings: { usage: setup.usage } } : {}) },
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
        [`${setupField}.operationId`]: remote.operationId };
    for (const collection of settlementAccounts) {
        const rows = db.collection<User>(collection), user = await rows.findOne(filter);
        if (!user) continue;
        if (user.localBilling?.customer) {
            if (!sameExternalReference(user.localBilling.customer, remote.customer)) return false;
            await activateSetup(rows, user, remote, collection === Collections.BILLING_DELETED_ACCOUNTS, new Date());
        } else if (user.localBilling?.feeWaiver) {
            const recovery = await recoverKnownSetup(adapter, user.localBilling, new Date(), remote);
            if (recovery.verified) await activateSetup(rows, user, recovery.verified, collection === Collections.BILLING_DELETED_ACCOUNTS, new Date(), true);
        }
        return true;
    }
    return false;
}

async function recoverKnownSetup(adapter: PaymentProviderAdapter, account: LocalBillingAccount, now: Date, matching?: PostpaidAuthorizationSnapshot):
    Promise<{ closed?: true; consumed?: true; review?: true; url?: string; verified?: PostpaidAuthorizationSnapshot }> {
    const setup = account.lifetimeUsageCheckout;
    if (!setup || !adapter.postpaid) return {};
    // A mandate-only setup can complete without a charge or before the checkout
    // response is saved. Match the separate server-created ID on the retrieved
    // authorization. If a payment exists, verify the full chain below instead.
    const mandateOnly = () => {
        if (!account.feeWaiver || account.customer || !matching || !setup.founderSetupId
            || matching.founderSetupId !== setup.founderSetupId || matching.operationId !== setup.operationId
            || matching.status !== 'ready' || matching.terminal || !matching.hasPaymentMethod
            || !sameExternalReference(matching.offer, account.lifetimeUsageOffer)) return {};
        assertProviderReference(adapter.scope, 'customer', matching.customer);
        assertProviderReference(adapter.scope, 'authorization', matching.authorization);
        return { verified: matching };
    };
    if (!setup.checkout) return mandateOnly();
    const checkout = await adapter.retrieveCheckout(setup.checkout);
    if (!sameExternalReference(checkout.checkout, setup.checkout)) return { review: true };
    if (!checkout.payment) {
        if (checkout.closedWithoutPayment) return matching ? { review: true } : { closed: true };
        if (checkout.status !== 'pending' && checkout.status !== 'succeeded') return { review: true };
        return mandateOnly();
    }
    assertProviderReference(adapter.scope, 'payment', checkout.payment);
    const payment = await adapter.retrievePayment(checkout.payment);
    if (!sameExternalReference(payment.payment, checkout.payment) || !sameExternalReference(payment.checkout, checkout.checkout)
        || (account.customer && !sameExternalReference(payment.customer, account.customer)) || payment.kind !== 'authorization' || !payment.authorization
        || payment.postpaidCorrelation?.operationId !== setup.operationId || payment.postpaidCorrelation.purpose !== 'setup'
        || payment.total.currency !== 'USD' || payment.total.amountMinor !== 0 || (payment.taxMinor ?? 0) !== 0 || (payment.netMinor ?? 0) !== 0
        || payment.reversals !== 'none' || payment.servicePeriods.length || (payment.products.length && (payment.products.length !== 1
            || payment.products[0].quantity !== 1 || !sameExternalReference(payment.products[0].offer, account.lifetimeUsageOffer)))) {
        return { review: true };
    }
    assertProviderReference(adapter.scope, 'authorization', payment.authorization);
    const remote = matching ?? await adapter.postpaid.retrieveAuthorization(payment.authorization);
    assertProviderReference(adapter.scope, 'customer', payment.customer);
    if (!sameExternalReference(remote.authorization, payment.authorization) || !sameExternalReference(remote.customer, payment.customer)
        || !sameExternalReference(remote.offer, account.lifetimeUsageOffer) || remote.operationId !== setup.operationId) {
        return { review: true };
    }
    if (account.feeWaiver && remote.founderSetupId && remote.founderSetupId !== setup.founderSetupId) return { review: true };
    if (account.feeWaiver && !account.customer && payment.status === 'succeeded' && checkout.status === 'succeeded'
        && remote.status === 'ready' && remote.hasPaymentMethod && !remote.terminal) return { verified: remote };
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
                    const found: Awaited<ReturnType<typeof api.listAuthorizations>> = account.customer
                        ? await api.listAuthorizations(account.customer, setup.startedAt, 12, page)
                        : await api.listFounderSetups?.(setup.operationId, setup.startedAt, 24, page) ?? { authorizations: [] };
                    for (const reference of found.authorizations) {
                        const remote = await api.retrieveAuthorization(reference);
                        if (!sameExternalReference(reference, remote.authorization)
                            || (account.customer && !sameExternalReference(account.customer, remote.customer))) {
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
                if (account.customer && matching?.status === 'ready' && matching.hasPaymentMethod) {
                    await activateSetup(rows, { ...user, localBilling: claimedAccount }, matching, collection === Collections.BILLING_DELETED_ACCOUNTS, now);
                    continue;
                }
                const recovery = await recoverKnownSetup(adapter, account, now, matching);
                if (recovery.verified) {
                    await activateSetup(rows, { ...user, localBilling: claimedAccount }, recovery.verified,
                        collection === Collections.BILLING_DELETED_ACCOUNTS, now, true);
                } else if (recovery.closed) await rows.updateOne(filter, { $unset: { [setupField]: '' } });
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

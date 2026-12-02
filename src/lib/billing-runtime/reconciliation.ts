import 'server-only';
import type { Db, Filter } from 'mongodb';
import { processProviderEvents } from '@/lib/billing/provider-events';
import { discoverProviderReversals } from '@/lib/billing/provider-reversal-discovery';
import { sameExternalReference } from '@/lib/billing/local-account';
import { providerPurchaseReceiptId, reconcilePendingProviderPurchases, reconcileProviderPaymentSnapshot } from '@/lib/billing/purchases';
import { assertProviderReference, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot, type ProviderEvent } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { reconcileAutomaticTopupEvent } from './automatic-topups';
import { reconcileLocalContractClosures } from './contract-closures';
import { isPendingLocalPlanChange, observeScheduledPlanChange } from './scheduled-plan-change';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { queueLocalBillingAlert } from './customer-billing-alerts';
import { reconcileRenewalRecovery } from './renewal-recovery';
import { reconcilePendingWalletRefunds } from './wallet-refunds';
import { advanceLifetimeConversion } from './lifetime-conversion';
import { processImmediateUpgrades } from './immediate-upgrade';
import { reconcileLifetimeMetering, reconcileLifetimeMeteringPayment, sweepLifetimeMetering } from './lifetime-metering';
import { reconcilePostpaidPayment } from './postpaid-collections';
import { reconcilePostpaidAuthorization, sweepPostpaidLifetimeSetup } from './postpaid-lifetime';

function purchaseDependencies(db: Db, adapter: PaymentProviderAdapter) {
    return { db, adapter, fulfill: (purchase: Parameters<typeof applyPurchasedBilling>[0]) => applyPurchasedBilling(purchase, db, adapter) };
}

function subscriptionFilter(scope: PaymentProviderAdapter['scope']): Filter<User> {
    return {
        'localBilling.source': 'subscription', 'localBilling.subscription.provider': scope.provider,
        'localBilling.subscription.merchantAccount': scope.merchantAccount, 'localBilling.subscription.environment': scope.environment,
        disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
    };
}

async function reconcileSubscription(db: Db, adapter: PaymentProviderAdapter, user: User) {
    const account = user.localBilling;
    if (!account?.paidThrough || !account.subscription || !adapter.recurring) return;
    const users = db.collection<User>(Collections.USERS);
    const current = await adapter.recurring.retrieve(account.subscription);
    const observedAt = new Date();
    const pending = account.planChange;
    const ownedOffer = sameExternalReference(current.offer, account.offer)
        || (isPendingLocalPlanChange(pending) && sameExternalReference(current.offer, pending!.target.offer));
    if (!sameExternalReference(current.subscription, account.subscription) || !sameExternalReference(current.customer, account.customer)
        || !ownedOffer) throw new Error('The provider subscription does not match the owned account.');
    if (pending) await observeScheduledPlanChange(db, user, current);
    // Provider cancellation is informational while a verified paid period still covers the account.
    if (account.cancelAtPeriodEnd !== current.cancelAtPeriodEnd) {
        await users.updateOne({ _id: user._id, localBilling: account }, { $set: { 'localBilling.cancelAtPeriodEnd': current.cancelAtPeriodEnd } });
    }
    const renewalRecovery = account.renewalRecovery;
    if (renewalRecovery && renewalRecovery.state !== 'quoted'
        && account.paidThrough.end.valueOf() === Date.parse(renewalRecovery.target.startsAt)) {
        const recovery = await reconcileRenewalRecovery(db, adapter, user).catch(() => undefined);
        if (recovery?.state === 'paid') return;
    }
    const staged = account.pendingRenewal;
    const stagedPayment = staged && staged.start <= observedAt ? await readPayment(adapter, staged.payment) : undefined;
    if (stagedPayment && staged) {
        const [period] = stagedPayment.servicePeriods;
        if (!sameExternalReference(stagedPayment.customer, account.customer) || stagedPayment.kind !== 'renewal'
            || stagedPayment.status === 'succeeded' && (stagedPayment.servicePeriods.length !== 1
                || !sameExternalReference(period.subscription, account.subscription)
                || Date.parse(period.startsAt) !== +staged.start || Date.parse(period.endsAt) !== +staged.end)) {
            throw new Error('The saved renewal payment no longer matches its owned service period.');
        }
        await applyLocalPaymentChange(db, adapter, stagedPayment, providerPurchaseReceiptId(staged.payment, 'wallet_topup'), observedAt);
    }
    if (!adapter.paymentHistory) return;
    const evidence = new Map<string, PaymentSnapshot>();
    const converting = account.lifetimeConversion?.state === 'paid';
    let unresolvedSourcePayment = Boolean(converting && stagedPayment && ['pending', 'action_required', 'uncertain'].includes(stagedPayment.status));
    let page: number | undefined = 0;
    for (let pages = 0; pages < 3 && page !== undefined; pages++) {
        const result = await adapter.paymentHistory.list({
            customer: account.customer, subscription: account.subscription, ...(!converting ? { status: 'succeeded' as const } : {}),
            since: new Date(account.paidThrough.end.getTime() - 7 * 86_400_000), limit: 10, page,
        });
        for (const ref of result.payments) {
            if (sameExternalReference(ref, stagedPayment?.payment) || evidence.has(ref.id)) continue;
            const payment = await readPayment(adapter, ref);
            if (!sameExternalReference(payment.customer, account.customer)) throw new Error('Payment history returned a different billing customer.');
            if (converting && ['pending', 'action_required', 'uncertain'].includes(payment.status)) unresolvedSourcePayment = true;
            if (['renewal', 'plan_change'].includes(payment.kind) && sameExternalReference(payment.servicePeriods[0]?.subscription, account.subscription)) {
                evidence.set(ref.id, payment);
            }
        }
        page = result.nextPage;
    }
    const sorted = [...evidence.values()].sort((left, right) => Date.parse(left.servicePeriods[0].startsAt) - Date.parse(right.servicePeriods[0].startsAt));
    for (const payment of sorted) await applyLocalPaymentChange(db, adapter, payment, providerPurchaseReceiptId(payment.payment, 'wallet_topup'));
    if (current.status === 'payment_due' && !current.cancelAtPeriodEnd && !current.scheduledChange
        && !isPendingLocalPlanChange(pending) && !account.lifetimeConversion && page === undefined && account.paidThrough.end <= observedAt) {
        const latest = await users.findOne({ _id: user._id });
        if (latest?.localBilling?.contractId === account.contractId && latest.localBilling.state === 'active'
            && (!latest.localBilling.pendingRenewal || latest.localBilling.pendingRenewal.adverse === 'refunded')
            && latest.localBilling.paidThrough?.end.valueOf() === account.paidThrough.end.valueOf()) {
            await queueLocalBillingAlert(db, latest, `${account.contractId}:${account.paidThrough.end.toISOString()}`, {
                kind: 'renewal_unpaid', contractId: account.contractId, paidThrough: account.paidThrough.end,
            }, observedAt);
        }
    }
    if (converting && page === undefined && !unresolvedSourcePayment) {
        await advanceLifetimeConversion(db, adapter, user.authSubject, current.status === 'ended');
    }
}

async function readPayment(adapter: PaymentProviderAdapter, ref: ExternalReference<'payment'>) {
    assertProviderReference(adapter.scope, 'payment', ref);
    const payment = await adapter.retrievePayment(ref);
    if (!sameExternalReference(ref, payment.payment)) throw new Error('The provider returned a different payment.');
    return payment;
}

async function reconcileEvent(db: Db, event: ProviderEvent, adapter: PaymentProviderAdapter, discoveryPartition?: string) {
    if (event.resource?.kind === 'authorization') {
        if (await reconcilePostpaidAuthorization(db, adapter, { ...event.resource, kind: 'authorization' })) return;
        await reconcileAutomaticTopupEvent(db, adapter, event);
        return;
    }
    if (event.resource?.kind === 'subscription') {
        const user = await db.collection<User>(Collections.USERS).findOne({
            ...subscriptionFilter(adapter.scope), 'localBilling.subscription.id': event.resource.id,
        });
        if (user) await reconcileSubscription(db, adapter, user);
        else await reconcileLifetimeMetering(db, adapter, { ...event.resource, kind: 'subscription' });
        return;
    }
    const ref = event.relatedPayment ?? (event.resource?.kind === 'payment' ? { ...event.resource, kind: 'payment' as const } : undefined);
    if (!ref) return;
    let expectedCustomer: ExternalReference<'customer'> | undefined;
    let expectedStatus = event.reversalStatus;
    if (discoveryPartition) {
        const history = adapter.reversalHistory;
        const resource = event.resource;
        if (history?.partition !== discoveryPartition || (resource?.kind !== 'refund' && resource?.kind !== 'dispute') || !event.relatedPayment) {
            throw new Error('The reversal candidate does not match the selected provider history.');
        }
        const owner = await history.retrieve({ reference: { ...resource, kind: resource.kind }, payment: ref, createdAt: event.occurredAt });
        if (!owner) return; // The business-wide feed includes other brands.
        if (owner.status === 'unknown') throw new Error('The provider reversal is still being verified.');
        expectedCustomer = owner.customer;
        expectedStatus = owner.status;
    }
    // Webhooks wake reconciliation. The payment read supplies success, paid dates, and current reversals.
    const payment = await readPayment(adapter, ref);
    if (expectedCustomer && !sameExternalReference(expectedCustomer, payment.customer)) {
        throw new Error('The provider reversal and original payment belong to different customers.');
    }
    if (event.relatedPayment) {
        const reversal = payment.reversalDetails?.find(detail => sameExternalReference(detail.reference, event.resource));
        const terminal = expectedStatus === 'reversed' || expectedStatus === 'cleared';
        if (!reversal || reversal.status === 'unknown' || (terminal && reversal.status !== expectedStatus)) {
            throw new Error('The provider reversal is still being verified.');
        }
    }
    if (payment.postpaidCorrelation) {
        if (await reconcilePostpaidPayment(db, adapter, payment)) return;
        if (payment.reversals !== 'none' || event.relatedPayment) {
            await applyLocalPaymentChange(db, adapter, payment, providerPurchaseReceiptId(ref, 'wallet_topup'));
        } else if (payment.kind === 'authorization' && payment.authorization) {
            await reconcilePostpaidAuthorization(db, adapter, payment.authorization);
        } else {
            await reconcileProviderPaymentSnapshot(payment, purchaseDependencies(db, adapter));
        }
        return;
    }
    if (await reconcileLifetimeMeteringPayment(db, adapter, payment)) return;
    if (payment.kind === 'authorization' || payment.kind === 'on_demand') {
        await reconcileAutomaticTopupEvent(db, adapter, event, payment);
        if (payment.kind === 'authorization' || (payment.reversals === 'none' && !event.relatedPayment)) return;
    }
    if (payment.reversals === 'none' && !['renewal', 'plan_change'].includes(payment.kind) && !event.relatedPayment) {
        await reconcileProviderPaymentSnapshot(payment, purchaseDependencies(db, adapter));
        return;
    }
    await applyLocalPaymentChange(db, adapter, payment, providerPurchaseReceiptId(ref, 'wallet_topup'));
}

async function reconcileDueSubscriptions(db: Db, adapter: PaymentProviderAdapter) {
    const result = { checked: 0, failed: 0 };
    if (!adapter.recurring) return result;
    const users = db.collection<User>(Collections.USERS);
    const started = Date.now();
    const now = new Date(started);
    const rows = await users.find({
        ...subscriptionFilter(adapter.scope), 'localBilling.state': 'active',
        ...(!adapter.paymentHistory ? { 'localBilling.pendingRenewal.payment.id': { $exists: true } } : {}),
        $and: [{ $or: [{ 'localBilling.paidThrough.end': { $lte: now } }, { 'localBilling.lifetimeConversion.state': 'paid' }] }],
        $or: [{ localRenewalCheckedAt: { $exists: false } }, { localRenewalCheckedAt: { $lte: new Date(started - 5 * 60_000) } }],
    }).sort({ localRenewalCheckedAt: 1, _id: 1 }).limit(8).toArray();
    for (const user of rows) {
        if (Date.now() - started > 30_000) break;
        await users.updateOne({ _id: user._id }, { $set: { localRenewalCheckedAt: now } });
        result.checked++;
        try { await reconcileSubscription(db, adapter, user); }
        catch { result.failed++; }
    }
    return result;
}

async function reconcileOpenReversals(db: Db, adapter: PaymentProviderAdapter) {
    const result = { checked: 0, failed: 0 };
    const now = new Date(), started = +now;
    const scope = {
        'localBilling.customer.provider': adapter.scope.provider, 'localBilling.customer.merchantAccount': adapter.scope.merchantAccount,
        'localBilling.customer.environment': adapter.scope.environment,
        'localBilling.reversalReviews': { $exists: true, $ne: {} },
        $or: [{ localRenewalCheckedAt: { $exists: false } }, { localRenewalCheckedAt: { $lte: new Date(started - 30 * 60_000) } }],
    };
    for (const name of [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS]) {
        const accounts = db.collection<User>(name);
        const active = name === Collections.USERS ? { 'localBilling.state': 'review', disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true } } : {};
        const rows = await accounts.find({ ...scope, ...active }).sort({ localRenewalCheckedAt: 1, _id: 1 }).limit(5).toArray();
        for (const user of rows) {
            if (Date.now() - started > 20_000) break;
            const pending = Object.values(user.localBilling?.reversalReviews ?? {})
                .filter(review => review.reason === 'pending' || review.reason === 'unverified' || review.reason === 'reserved_wallet_value');
            await accounts.updateOne({ _id: user._id }, { $set: { localRenewalCheckedAt: now } });
            for (const review of pending.slice(0, 3)) {
                if (Date.now() - started > 20_000) break;
                result.checked++;
                try {
                    const payment = await readPayment(adapter, review.payment);
                    await applyLocalPaymentChange(db, adapter, payment, providerPurchaseReceiptId(review.payment, 'wallet_topup'));
                } catch { result.failed++; }
            }
        }
    }
    return result;
}

export async function processPaymentInbox(db: Db, adapter: PaymentProviderAdapter, includeDiscovery = false) {
    return processProviderEvents({
        db, scope: adapter.scope, discoveryPartition: includeDiscovery ? adapter.reversalHistory?.partition : undefined,
        resolveAdapter: scope => scope.provider === adapter.scope.provider && scope.merchantAccount === adapter.scope.merchantAccount
            && scope.environment === adapter.scope.environment ? adapter : null,
        reconcile: (event, provider, partition) => reconcileEvent(db, event, provider, partition),
    });
}

export async function reconcilePaymentProvider(db: Db, adapter: PaymentProviderAdapter) {
    const reversalDiscovery = await discoverProviderReversals({ db, adapter });
    const events = await processPaymentInbox(db, adapter, true);
    const purchases = await reconcilePendingProviderPurchases(purchaseDependencies(db, adapter));
    const immediateUpgrades = await processImmediateUpgrades(db, adapter);
    const renewals = await reconcileDueSubscriptions(db, adapter);
    await sweepLifetimeMetering(db, adapter);
    const postpaidSetup = await sweepPostpaidLifetimeSetup(db, adapter);
    const reversals = await reconcileOpenReversals(db, adapter);
    const walletRefunds = await reconcilePendingWalletRefunds(db, adapter,
        payment => applyLocalPaymentChange(db, adapter, payment, providerPurchaseReceiptId(payment.payment, 'wallet_topup')));
    const closures = await reconcileLocalContractClosures(db, adapter);
    return { events, purchases, immediateUpgrades, renewals, reversals, reversalDiscovery, walletRefunds, closures, postpaidSetup };
}

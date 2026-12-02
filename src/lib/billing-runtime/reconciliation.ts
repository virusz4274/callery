import 'server-only';
import type { Db } from 'mongodb';
import { processProviderEvents } from '@/lib/billing/provider-events';
import { discoverProviderReversals } from '@/lib/billing/provider-reversal-discovery';
import { sameExternalReference } from '@/lib/billing/local-account';
import { reconcilePendingProviderPurchases, reconcileProviderPaymentSnapshot } from '@/lib/billing/purchases';
import { assertProviderReference, type ExternalReference, type PaymentProviderAdapter, type ProviderEvent } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { applyInitialPaymentReversal, applyPurchasedBilling } from './fulfillment';
import { reconcilePostpaidPayment } from './postpaid-collections';
import { reconcilePostpaidAuthorization, sweepPostpaidLifetimeSetup } from './postpaid-lifetime';

function purchaseDependencies(db: Db, adapter: PaymentProviderAdapter) {
    return { db, adapter, fulfill: (purchase: Parameters<typeof applyPurchasedBilling>[0]) => applyPurchasedBilling(purchase, db, adapter) };
}

async function readPayment(adapter: PaymentProviderAdapter, ref: ExternalReference<'payment'>) {
    assertProviderReference(adapter.scope, 'payment', ref);
    const payment = await adapter.retrievePayment(ref);
    if (!sameExternalReference(ref, payment.payment)) throw new Error('The provider returned a different payment.');
    return payment;
}

async function reconcileEvent(db: Db, event: ProviderEvent, adapter: PaymentProviderAdapter, discoveryPartition?: string) {
    if (event.resource?.kind === 'authorization') {
        await reconcilePostpaidAuthorization(db, adapter, { ...event.resource, kind: 'authorization' });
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
    if (await reconcilePostpaidPayment(db, adapter, payment)) return;
    if (payment.reversals !== 'none' || event.relatedPayment) {
        await applyInitialPaymentReversal(db, payment);
    } else if (payment.kind === 'authorization' && payment.authorization) {
        await reconcilePostpaidAuthorization(db, adapter, payment.authorization);
    } else if (payment.kind === 'on_demand' || payment.kind === 'one_time') {
        await reconcileProviderPaymentSnapshot(payment, purchaseDependencies(db, adapter));
    }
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
                .filter(review => review.reason === 'pending');
            await accounts.updateOne({ _id: user._id }, { $set: { localRenewalCheckedAt: now } });
            for (const review of pending.slice(0, 3)) {
                if (Date.now() - started > 20_000) break;
                result.checked++;
                try {
                    const payment = await readPayment(adapter, review.payment);
                    await applyInitialPaymentReversal(db, payment);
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
    const postpaidSetup = await sweepPostpaidLifetimeSetup(db, adapter);
    const reversals = await reconcileOpenReversals(db, adapter);
    return { events, purchases, reversals, reversalDiscovery, postpaidSetup };
}

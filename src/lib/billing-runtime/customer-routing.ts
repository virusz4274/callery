import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { findPublishedOffer } from '@/lib/billing/offer-catalog';
import { findActiveProviderPurchase, startProviderPurchase, type ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { withBillingLease } from './account-lock';
import { loadConfiguredDodoRuntime } from './dodo-config';

function paymentOperationUrl(url: string, operationId: string) {
    const result = new URL(url);
    result.searchParams.delete('success');
    result.searchParams.delete('canceled');
    result.searchParams.set('paymentOperation', operationId);
    return result.href;
}

type CheckoutUrls = { success: string; cancel: string };

export async function startDodoPlanCheckout(
    subject: string, planKey: string, catalogVersion: string, urls: CheckoutUrls, db: Db,
): Promise<ProviderPurchaseStatus> {
    return withBillingLease(db, subject, async user => {
        if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery?.purgingAt
            || hasBlockingBillingReview(user.billingReview)
            || user.billingEntitlement?.source !== 'trial' || user.localBilling) {
            throw new PaymentProviderError('unsupported', 'This account already has billing or needs review before changing plans.');
        }
        const runtime = await loadConfiguredDodoRuntime(db);
        if (runtime && !runtime.publication) throw new PaymentProviderError('unsupported', 'Publish approved offers before checking out.');
        if (runtime?.collectionStatus !== 'ready' || !runtime.publication) {
            const pending = await findActiveProviderPurchase(subject, db);
            if (pending) return { operationId: pending.operationId, status: pending.status };
            throw new PaymentProviderError('unsupported', 'New purchases with Dodo are paused.');
        }
        const terms = findPublishedOffer(runtime.publication, planKey, catalogVersion);
        const operationId = randomUUID();
        const interval = terms.interval === 'month' ? 'month' : undefined;
        return startProviderPurchase({ subject, offerVersion: terms.catalogVersion, terms, request: {
            operationId, purpose: interval ? 'subscription' : 'lifetime', offer: terms.offer, price: terms.price, interval,
            customer: { email: user.email, name: user.name || undefined },
            returnUrl: paymentOperationUrl(urls.success, operationId), cancelUrl: paymentOperationUrl(urls.cancel, operationId),
        } }, { db, adapter: runtime.adapter });
    });
}

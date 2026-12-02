import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { findPublishedOffer } from '@/lib/billing/offer-catalog';
import { findActiveProviderPurchase, startProviderPurchase, type ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { withBillingLease } from './account-lock';
import { loadConfiguredDodoRuntime } from './dodo-config';
import { paymentOperationUrl } from './local-wallet-checkout';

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
        if (!runtime?.collectionEnabled) {
            const pending = await findActiveProviderPurchase(subject, 'base', db);
            if (pending && pending.status !== 'paid') return { operationId: pending.operationId, status: pending.status };
            throw new PaymentProviderError('unsupported', 'New purchases with Dodo are paused.');
        }
        if (!runtime.publication) throw new PaymentProviderError('unsupported', 'Publish approved offers before checking out.');
        const terms = findPublishedOffer(runtime.publication, planKey, catalogVersion);
        const operationId = randomUUID();
        const interval = terms.interval === 'lifetime' ? undefined : terms.interval;
        return startProviderPurchase({ subject, offerVersion: terms.catalogVersion, terms, request: {
            operationId, purpose: interval ? 'subscription' : 'lifetime', offer: terms.offer, price: terms.price, interval,
            ...(interval && terms.usageMeters ? { usageMeters: terms.usageMeters } : {}),
            customer: { email: user.email, name: user.name || undefined },
            returnUrl: paymentOperationUrl(urls.success, operationId), cancelUrl: paymentOperationUrl(urls.cancel, operationId),
        } }, { db, adapter: runtime.adapter });
    });
}

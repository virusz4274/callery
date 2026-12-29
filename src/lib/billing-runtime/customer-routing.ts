import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { findPublishedOffer, initialCheckoutPrice, initialStorageAddons } from '@/lib/billing/offer-catalog';
import { findActiveFounderPurchase, findActiveProviderPurchase, startProviderPurchase, type ProviderPurchaseStatus } from '@/lib/billing/purchases';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import { withBillingLease } from './account-lock';
import { loadConfiguredDodoRuntime } from './dodo-config';
import { claimFounderAccess, founderAccess } from './founder-sales';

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
    readRuntime = loadConfiguredDodoRuntime, storageAddonVersion?: string,
): Promise<ProviderPurchaseStatus> {
    return withBillingLease(db, subject, async user => {
        if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || user.billingRecovery?.purgingAt
            || hasBlockingBillingReview(user.billingReview)
            || user.billingEntitlement?.source !== 'trial' || user.localBilling) {
            throw new PaymentProviderError('unsupported', 'This account already has billing or needs review before changing plans.');
        }
        const runtime = await readRuntime(db);
        if (runtime && !runtime.publication) throw new PaymentProviderError('unsupported', 'Publish approved offers before checking out.');
        if (runtime?.collectionStatus !== 'ready' || !runtime.publication) {
            const pending = await findActiveProviderPurchase(subject, db);
            if (pending) return { operationId: pending.operationId, status: pending.status };
            throw new PaymentProviderError('unsupported', 'New purchases with Dodo are paused.');
        }
        const terms = findPublishedOffer(runtime.publication, planKey, catalogVersion);
        if (storageAddonVersion !== undefined) {
            const pack = initialStorageAddons(terms, runtime.publication.storageAddons).find(tier => tier.version === storageAddonVersion);
            if (!pack) throw new PaymentProviderError('invalid_request', 'This storage pack is unavailable. Reload pricing before checking out.');
            terms.initialStorageAddon = pack;
        }
        let access;
        if (terms.interval === 'lifetime') {
            const pending = await findActiveFounderPurchase(subject, db, terms);
            if (pending) return pending;
            access = await founderAccess(db, runtime.scope, terms, user);
            if (!access) throw new PaymentProviderError('unsupported', 'Founder access is unavailable for this account.');
        }
        const operationId = access?.invitationId ?? randomUUID();
        const interval = terms.interval === 'month' ? 'month' : undefined;
        return startProviderPurchase({ subject, offerVersion: terms.catalogVersion, terms, request: {
            operationId, purpose: interval ? 'subscription' : 'lifetime', offer: terms.offer, price: initialCheckoutPrice(terms), interval,
            customer: { email: user.email, name: user.name || undefined },
            returnUrl: paymentOperationUrl(urls.success, operationId), cancelUrl: paymentOperationUrl(urls.cancel, operationId),
        } }, { db, adapter: runtime.adapter,
            beforeCheckout: access ? () => claimFounderAccess(db, runtime.scope, user, access) : undefined });
    });
}

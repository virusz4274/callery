import 'server-only';
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { hasBlockingBillingReview, hasBlockingFinancialReview } from '@/lib/billing/financial-review';
import { localServiceCovers } from '@/lib/billing/local-account';
import { assertProviderReference, PaymentProviderError } from '@/lib/billing/providers/contract';
import { startProviderPurchase } from '@/lib/billing/purchases';
import { withBillingLease } from './account-lock';
import type { ResolveLocalPaymentConnection } from './local-payment-connection';

export function paymentOperationUrl(url: string, operationId: string) {
    const target = new URL(url);
    target.searchParams.delete('success');
    target.searchParams.delete('canceled');
    target.searchParams.delete('topup');
    target.searchParams.set('paymentOperation', operationId);
    return target.href;
}

export async function startLocalWalletCheckout(db: Db, subject: string, amountMinor: number,
    urls: { success: string; cancel: string }, resolveConnection: ResolveLocalPaymentConnection) {
    return withBillingLease(db, subject, async current => {
        const local = current.localBilling;
        if (!local || current.disabled || current.softDelete?.isDeleted || current.teamInvitationPending
            || !localServiceCovers(local) || hasBlockingBillingReview(current.billingReview)
            || hasBlockingFinancialReview(current.billingAccount) || current.billingRecovery?.purgingAt) {
            throw new PaymentProviderError('unsupported', 'Restore your paid access before purchasing usage credit.');
        }
        if (current.localAutomaticTopup?.charge) {
            throw new PaymentProviderError('unsupported', 'An automatic top-up is awaiting confirmation. Check Billing & Plans before buying more credit.');
        }
        if (current.billingProviderSelection && current.billingProviderSelection !== local.customer.provider) {
            throw new PaymentProviderError('unsupported', 'The saved payment connection changed. Reload Billing & Plans.');
        }
        const { adapter, collectionEnabled, manualWalletOffer: offer } = await resolveConnection(db, local.customer);
        if (!collectionEnabled || !offer) throw new PaymentProviderError('unsupported', 'Usage credit purchases are paused.');
        assertProviderReference(adapter.scope, 'customer', local.customer);
        assertProviderReference(adapter.scope, 'offer', offer);
        const operationId = randomUUID();
        return startProviderPurchase({
            subject, offerVersion: JSON.stringify([offer.id, amountMinor]), request: {
                operationId, purpose: 'wallet_topup', offer, price: { currency: 'USD', amountMinor }, customer: local.customer,
                returnUrl: paymentOperationUrl(urls.success, operationId), cancelUrl: paymentOperationUrl(urls.cancel, operationId),
            },
        }, { db, adapter });
    });
}

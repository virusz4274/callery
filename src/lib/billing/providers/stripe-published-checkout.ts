import 'server-only';
import type Stripe from 'stripe';
import { stripeObjectId } from '@/lib/stripe/objects';
import {
    assertProviderReference, externalReference, PaymentProviderError, type CheckoutRedirect,
    type CheckoutRequest, type Money, type PaymentProviderAdapter, type ProviderScope,
} from './contract';

type StripePublishedCheckout = Pick<PaymentProviderAdapter, 'scope'> & {
    startCheckout(request: Parameters<PaymentProviderAdapter['startCheckout']>[0]): Promise<CheckoutRedirect & { expiresAt: string }>;
};

type FrozenCheckout = { subject: string; price: Money; interval?: CheckoutRequest['interval']; params: Stripe.Checkout.SessionCreateParams };

/** Legacy published Stripe operations retain the exact archived SDK payload and idempotency key. */
export function stripePublishedCheckoutAdapter(stripe: Pick<Stripe, 'accounts' | 'checkout'>, scope: ProviderScope, frozen: FrozenCheckout): StripePublishedCheckout {
    return {
        scope,
        async startCheckout(input) {
            if (scope.provider !== 'stripe' || !scope.merchantAccount.startsWith('acct_')
                || !('id' in input.customer) || (input.purpose !== 'subscription' && input.purpose !== 'lifetime')) {
                throw new PaymentProviderError('invalid_request', 'Invalid published Stripe checkout scope or purpose.');
            }
            assertProviderReference(scope, 'customer', input.customer);
            assertProviderReference(scope, 'offer', input.offer);
            const params = frozen.params;
            const mode = input.purpose === 'lifetime' ? 'payment' : 'subscription';
            const line = params.line_items?.[0];
            if (!input.operationId || !input.customer.id.startsWith('cus_') || !input.offer.id.startsWith('price_')
                || !Number.isSafeInteger(input.price.amountMinor) || input.price.amountMinor <= 0 || input.price.currency !== 'USD'
                || input.price.amountMinor !== frozen.price.amountMinor || input.price.currency !== frozen.price.currency || input.interval !== frozen.interval
                || params.mode !== mode || params.metadata?.checkoutAttemptId !== input.operationId
                || params.metadata.authSubject !== frozen.subject || params.client_reference_id !== frozen.subject
                || params.customer !== input.customer.id || params.line_items?.length !== 1 || line?.price !== input.offer.id || line.quantity !== 1
                || params.success_url !== input.returnUrl || params.cancel_url !== input.cancelUrl
                || (input.purpose === 'subscription' ? !input.interval : input.interval !== undefined)) {
                throw new PaymentProviderError('invalid_request', 'The Stripe checkout does not match its stored published attempt.');
            }

            const account = await stripe.accounts.retrieve(null).catch(() => {
                throw new PaymentProviderError('preflight_failed', 'Could not verify the published Stripe merchant for checkout.');
            });
            if (account.id !== scope.merchantAccount) {
                throw new PaymentProviderError('unsupported', 'The Stripe key does not match the published checkout merchant.');
            }
            const created = await stripe.checkout.sessions.create(params, { idempotencyKey: `checkout:${input.operationId}` }).catch(() => {
                throw new PaymentProviderError('uncertain', 'Stripe could not confirm the checkout submission. Please retry shortly.');
            });
            const checkout = externalReference(scope, 'checkout', created.id);
            if (!created.id.startsWith('cs_') || created.livemode !== (scope.environment === 'live')
                || stripeObjectId(created.customer) !== input.customer.id || created.status !== 'open' || created.mode !== mode
                || created.metadata?.checkoutAttemptId !== input.operationId || created.client_reference_id !== frozen.subject
                || !Number.isSafeInteger(created.expires_at) || created.expires_at <= 0 || !created.url) {
                throw new PaymentProviderError('uncertain', 'Stripe returned inconsistent checkout evidence.', checkout);
            }
            const url = URL.parse(created.url);
            if (!url || url.protocol !== 'https:' || url.username || url.password) {
                throw new PaymentProviderError('uncertain', 'Stripe returned an invalid checkout redirect.', checkout);
            }
            return { checkout, redirectUrl: created.url, expiresAt: new Date(created.expires_at * 1000).toISOString() };
        },
    };
}

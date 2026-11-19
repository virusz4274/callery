import 'server-only';
import type Stripe from 'stripe';
import { stripeObjectId } from '@/lib/stripe/objects';
import { readRestrictedPortalConfiguration } from '@/lib/stripe/portal';
import { assertProviderReference, PaymentProviderError, type PaymentProviderAdapter, type ProviderScope } from './contract';

type StripePortalAdapter = Pick<PaymentProviderAdapter, 'scope'> & Required<Pick<PaymentProviderAdapter, 'customerPortal'>>;

export async function stripeCustomerPortal(stripe: Pick<Stripe, 'accounts' | 'billingPortal' | 'customers'>, appOrigin: string,
    configurationId?: string, expectedMerchant = process.env.STRIPE_BILLING_ACCOUNT_ID?.trim()): Promise<StripePortalAdapter> {
    const configuration = await readRestrictedPortalConfiguration(stripe, configurationId);
    const account = await stripe.accounts.retrieve(null).catch(() => {
        throw new PaymentProviderError('preflight_failed', 'Could not verify the Stripe portal merchant.');
    });
    if (!/^acct_[A-Za-z0-9]+$/.test(account.id) || expectedMerchant && account.id !== expectedMerchant || typeof configuration.livemode !== 'boolean') {
        throw new PaymentProviderError('unsupported', 'The Stripe portal does not match the configured merchant or mode.');
    }
    const scope: ProviderScope = { provider: 'stripe', merchantAccount: account.id, environment: configuration.livemode ? 'live' : 'test' };
    return { scope, customerPortal: {
        async create(ref, returnUrl) {
            assertProviderReference(scope, 'customer', ref);
            const target = URL.parse(returnUrl);
            if (!ref.id.startsWith('cus_') || !target || target.origin !== appOrigin || target.username || target.password) {
                throw new PaymentProviderError('invalid_request', 'The Stripe portal return URL or customer is invalid.');
            }
            const customer = await stripe.customers.retrieve(ref.id);
            if (customer.deleted || customer.id !== ref.id || customer.livemode !== configuration.livemode) {
                throw new PaymentProviderError('unsupported', 'The Stripe portal customer does not match its account or mode.');
            }
            const session = await stripe.billingPortal.sessions.create({ customer: ref.id, return_url: returnUrl, configuration: configuration.id });
            const url = URL.parse(session.url);
            if (session.customer !== ref.id || session.livemode !== configuration.livemode || stripeObjectId(session.configuration) !== configuration.id
                || !url || url.protocol !== 'https:' || url.username || url.password) {
                throw new PaymentProviderError('invalid_response', 'Stripe returned a portal for a different customer or configuration.');
            }
            return session.url;
        },
    } };
}

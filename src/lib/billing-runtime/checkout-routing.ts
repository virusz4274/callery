import 'server-only';
import type { NextRequest } from 'next/server';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { CheckoutBodySchema, respondToCheckout, type CheckoutHttpDependencies } from './checkout-http';
import { checkoutProviderForAccount } from './provider-selection';
import { registeredLocalPaymentProviders, type DispatchCheckout, type LocalCheckoutConnection } from './local-payment-providers';

export function createCheckoutDispatch(connections: ReadonlyMap<string, () => Promise<LocalCheckoutConnection>>): DispatchCheckout {
    return async input => {
        const { subject, user, body, urls, database } = input;
        const provider = checkoutProviderForAccount(user);
        const connection = provider === 'stripe' ? undefined : await connections.get(provider)?.();
        if (body.replacementSubscription) {
            if (!connection?.replace || user.localBilling?.source !== 'subscription') {
                throw new PaymentProviderError('unsupported', 'There is no supported subscription to replace.');
            }
            return connection.replace(input);
        }
        if (provider !== 'stripe') {
            if (!connection) throw new PaymentProviderError('unsupported', 'The saved payment connection is unavailable.');
            if (!user.billingProviderSelection || user.localBilling || !connection.releaseEnrollment) return connection.start(input);
            const db = await database();
            if (!await connection.releaseEnrollment(db, subject)) return connection.start({ ...input, database: async () => db });
        }
        if (user.billingMigrationWalletRetirement) {
            throw new PaymentProviderError('unsupported', 'Continue managing your payment from Billing & Plans.');
        }
        const { checkoutPublishedStripePlan } = await import('./stripe-checkout');
        return checkoutPublishedStripePlan(await database(), subject, body, urls);
    };
}

const dispatchCheckout = createCheckoutDispatch(registeredLocalPaymentProviders);

export function handleBillingCheckout(req: NextRequest, dependencies?: CheckoutHttpDependencies, dispatch = dispatchCheckout) {
    return respondToCheckout(req, CheckoutBodySchema, dispatch, dependencies);
}

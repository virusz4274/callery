import 'server-only';
import type { NextRequest } from 'next/server';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { respondToCheckout, type CheckoutDispatch, type CheckoutHttpDependencies } from './checkout-http';
import { dodoPaymentProvider } from './dodo-payment-provider';

const dispatchCheckout: CheckoutDispatch = async input => {
    if (!input.body.replacementSubscription) return dodoPaymentProvider.start(input);
    if (input.user.localBilling?.source !== 'subscription') {
        throw new PaymentProviderError('unsupported', 'There is no supported subscription to replace.');
    }
    return dodoPaymentProvider.replace(input);
};

export function handleBillingCheckout(req: NextRequest, dependencies?: CheckoutHttpDependencies, dispatch = dispatchCheckout) {
    return respondToCheckout(req, dispatch, dependencies);
}

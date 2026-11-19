import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { CheckoutBodySchema, checkoutHttpDependencies, respondToCheckout, type CheckoutHttpDependencies } from '@/lib/billing-runtime/checkout-http';
import { checkoutProviderForAccount } from '@/lib/billing-runtime/provider-selection';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { createOrResumeCheckout } from './checkout';
import { checkoutPublishedStripePlan } from '@/lib/billing-runtime/stripe-checkout';
export { checkoutPublishedStripePlan } from '@/lib/billing-runtime/stripe-checkout';

const LegacyCheckoutBodySchema = CheckoutBodySchema.partial({ planKey: true, catalogVersion: true })
    .extend({ priceId: z.string().trim().max(200).optional() }).refine(body => body.priceId || body.planKey);

type LegacyCheckoutDependencies = CheckoutHttpDependencies & { checkout: typeof createOrResumeCheckout };
const legacyDependencies = { ...checkoutHttpDependencies, checkout: createOrResumeCheckout };

export function handleStripeCheckout(req: NextRequest, dependencies: LegacyCheckoutDependencies = legacyDependencies) {
    return respondToCheckout(req, LegacyCheckoutBodySchema, async ({ subject, user, body, urls, database }) => {
        if (checkoutProviderForAccount(user) !== 'stripe' || user.billingMigrationWalletRetirement) {
            throw new PaymentProviderError('unsupported', 'Continue managing your payment from Billing & Plans.');
        }
        return checkoutPublishedStripePlan(await database(), subject, body, urls, dependencies.checkout, true);
    }, dependencies, true);
}

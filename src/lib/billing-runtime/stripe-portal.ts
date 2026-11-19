import 'server-only';
import type { Db } from 'mongodb';
import { getStripe } from '@/lib/stripe';
import { ensureStripeCustomerId } from '@/lib/stripe/customer';
import { requireLegacyStripeAccount } from '@/lib/stripe/http';
import { externalReference, PaymentProviderError } from '@/lib/billing/providers/contract';
import { stripeCustomerPortal } from '@/lib/billing/providers/stripe-portal';
import { withBillingLease } from './account-lock';

export async function openStripeAccountPortal(db: Db, subject: string, returnUrl: string, appOrigin: string, stripe = getStripe()) {
    const adapter = await stripeCustomerPortal(stripe, appOrigin);
    return withBillingLease(db, subject, async latest => {
        requireLegacyStripeAccount(latest);
        if (latest.disabled || latest.softDelete?.isDeleted || latest.teamInvitationPending || latest.billingReview?.reason === 'customer_deleted_with_financial_history') {
            throw new PaymentProviderError('unsupported', 'The billing portal is unavailable for this account.');
        }
        if (latest.billingMigrationActiveCutover || latest.billingMigrationWalletRetirement) {
            throw new PaymentProviderError('unsupported', 'Stripe billing changes are paused during your Dodo handoff.');
        }
        const customer = latest.stripeCustomerId || await ensureStripeCustomerId(latest, { db, stripe });
        return adapter.customerPortal.create(externalReference(adapter.scope, 'customer', customer), returnUrl);
    });
}

import 'server-only';
import type { Db } from 'mongodb';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import { createOrResumeCheckout, CheckoutConflictError } from '@/lib/stripe/checkout';
import { BillingConfigurationError } from '@/lib/stripe/metering';
import { getActiveCatalogBundle } from '@/lib/stripe/catalog-bundle';

export async function checkoutPublishedStripePlan(db: Db, subject: string, selection: { planKey?: string; catalogVersion?: string; priceId?: string },
    urls: { success: string; cancel: string }, checkout = createOrResumeCheckout, legacy = false) {
    const { priceId, planKey, catalogVersion } = selection;
    const bundle = await getActiveCatalogBundle(db);
    const offers = bundle?.plans.filter(entry => entry.plan.isActive && !entry.plan.isDefault && !entry.plan.archivedAt
        && (!priceId || entry.plan.stripePriceId === priceId) && (!planKey || entry.plan.key === planKey));
    const selected = catalogVersion ? offers?.find(entry => entry.catalogVersion === catalogVersion) : offers?.[0];
    if (catalogVersion && !selected && offers?.length) {
        throw new PaymentProviderError('unsupported', 'The published offer changed. Reload the pricing page before checking out.');
    }
    if (!selected || (legacy && !selected.plan.stripePriceId)) {
        throw new PaymentProviderError('invalid_request', 'Invalid plan. Please choose a valid paid plan and try again.');
    }
    try {
        return { url: await checkout(subject, { ...selected.plan, usageTariffs: selected.usageTariffs }, urls) };
    } catch (error) {
        if (error instanceof CheckoutConflictError) throw new PaymentProviderError('unsupported', error.message);
        if (error instanceof BillingConfigurationError) throw new PaymentProviderError('invalid_request', error.message);
        throw error;
    }
}

import 'server-only';
import type { CommercialOffer } from '@/lib/billing/offer-catalog';
import type { PublicPlan } from '@/lib/billing/public-types';
import { usagePricePresentation } from '@/lib/billing/usage-presentation';

export function publicOffer(offer: CommercialOffer): PublicPlan {
    const interval = offer.interval === 'month' ? 'monthly' : offer.interval === 'year' ? 'yearly' : 'lifetime';
    return { id: offer.catalogVersion, key: offer.planKey, name: offer.name, description: offer.description, features: offer.features,
        price: offer.price.amountMinor / 100, currency: offer.price.currency, interval,
        isPurchasable: true, catalogVersion: offer.catalogVersion,
        storageBytes: offer.allowance.storageBytes, weightedMinutes: offer.allowance.transcriptionSeconds / 60,
        ...(offer.postpaid ? { overageBilling: 'postpaid' as const } : offer.usageMeters ? { overageBilling: 'metered' as const } : {}),
        usagePricing: usagePricePresentation(offer.tariffs.storage.usageTier, offer.tariffs) };
}

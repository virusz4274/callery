import 'server-only';
import type { UsagePricingTier } from '@/lib/billing/catalog';
import { usagePricePresentation as retailUsagePricePresentation, type UsagePricePresentation } from '@/lib/billing/usage-presentation';
import { assertUsageTariff, type UsageTariffPair } from './usage-tariff';

export type { UsagePricePresentation } from '@/lib/billing/usage-presentation';

/** Never advertise a legacy tariff whose Stripe meter mapping failed validation. */
export function usagePricePresentation(tier: UsagePricingTier, tariffs?: UsageTariffPair): UsagePricePresentation {
    if (tariffs) {
        try {
            assertUsageTariff(tariffs.transcription);
            assertUsageTariff(tariffs.storage);
        } catch {
            return retailUsagePricePresentation(tier);
        }
    }
    return retailUsagePricePresentation(tier, tariffs);
}

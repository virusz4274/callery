import 'server-only';
import type { Db } from 'mongodb';
import { initialStorageAddons, type findPublishedOffer, type CommercialOffer } from '@/lib/billing/offer-catalog';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import type { User } from '@/lib/db/types';
import type { PublicPlan } from '@/lib/billing/public-types';
import { usagePricePresentation } from '@/lib/billing/usage-presentation';
import { founderAccess, founderTerms } from './founder-sales';

export async function visiblePlans(db: Db, publication: Parameters<typeof findPublishedOffer>[0], ready: boolean, buyer?: User | null) {
    const founder = founderTerms(publication);
    const showFounder = founder && await founderAccess(db, publication.scope, founder, buyer);
    const initial = ready && buyer?.billingEntitlement?.source === 'trial' && !buyer.localBilling && !buyer.disabled
        && !buyer.softDelete?.isDeleted && !buyer.teamInvitationPending && !buyer.billingRecovery?.purgingAt && !hasBlockingBillingReview(buyer.billingReview);
    return publication.offers.filter(offer => offer.interval === 'month' || showFounder)
        .map(offer => {
            const plan = { ...publicOffer(offer), isPurchasable: ready };
            if (buyer !== undefined && !initial) return plan;
            const tiers = initialStorageAddons(offer, publication.storageAddons);
            if (!tiers.length) return plan;
            if (initial) return { ...plan, storageAddons: tiers };
            return { ...plan, storagePacks: tiers.map(({ storageBytes, amountMinor }) => ({ storageBytes, amountMinor })) };
        })
        .sort((a, b) => a.price - b.price || a.name.localeCompare(b.name));
}

export function publicOffer(offer: CommercialOffer): PublicPlan {
    const interval = offer.interval === 'month' ? 'monthly' : 'lifetime';
    return { id: offer.catalogVersion, key: offer.planKey, name: offer.name, description: offer.description, features: offer.features,
        price: offer.price.amountMinor / 100, currency: offer.price.currency, interval,
        isPurchasable: true, catalogVersion: offer.catalogVersion,
        storageBytes: offer.allowance.storageBytes, weightedMinutes: offer.allowance.transcriptionSeconds / 60,
        overageBilling: 'postpaid',
        usagePricing: usagePricePresentation(offer.tariffs.storage.usageTier, offer.tariffs) };
}

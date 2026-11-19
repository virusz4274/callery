import 'server-only';
import { isDeepStrictEqual } from 'node:util';
import type { Db } from 'mongodb';
import { assertPublishedPlan, type PublishedCatalog } from '@/lib/stripe/catalog-publication';
import { getActiveCatalogBundle, type BillingCatalogBundle, type CatalogPlanEntry } from '@/lib/stripe/catalog-bundle';
import { usagePricePresentation } from '@/lib/stripe/usage-presentation';
import type { LocalBillingOffer } from '@/lib/billing/local-account';
import type { PublicPlan } from '@/lib/billing/public-types';
import { externalReference, PaymentProviderError, type ProviderScope } from '@/lib/billing/providers/contract';
import { createUsageTariffSnapshot, type UsageTariffSnapshot } from '@/lib/billing/usage-tariff';
import type { TestDodoOfferBinding } from './dodo-config';

function retailTariff(tariff: UsageTariffSnapshot, version: string) {
    return createUsageTariffSnapshot({
        catalogVersion: version,
        usageTier: tariff.usageTier,
        kind: tariff.kind,
        currency: tariff.currency,
        quantityUnit: tariff.quantityUnit,
        unitAmountDecimal: tariff.unitAmountDecimal,
        minimumChargeMicros: tariff.minimumChargeMicros,
    });
}

export function configuredDodoOffer(bundle: BillingCatalogBundle, entry: CatalogPlanEntry, scope: ProviderScope,
    binding: TestDodoOfferBinding): LocalBillingOffer {
    const interval = entry.plan.interval === 'monthly' ? 'month' : entry.plan.interval === 'yearly' ? 'year' : entry.plan.interval === 'lifetime' ? 'lifetime' : undefined;
    if (binding.planKey !== entry.plan.key || binding.catalogVersion !== entry.catalogVersion
        || scope.provider !== 'dodo' || scope.environment !== 'test' || bundle.livemode || bundle.state !== 'published'
        || !interval || entry.plan.currency.toUpperCase() !== 'USD'
        || binding.amountMinor / 100 !== entry.plan.price || entry.plan.billingCatalogVersion !== entry.catalogVersion) {
        throw new PaymentProviderError('unsupported', 'This published offer is not mapped to a Dodo test product.');
    }
    const allowance = { storageBytes: entry.plan.limits.storage, transcriptionSeconds: entry.plan.limits.transcription };
    if (Object.values(allowance).some(value => !Number.isSafeInteger(value) || value < 0)) {
        throw new PaymentProviderError('invalid_request', 'The published offer has invalid allowances.');
    }
    return {
        planKey: entry.plan.key,
        displayName: entry.plan.name,
        catalogVersion: entry.catalogVersion,
        offer: externalReference(scope, 'offer', binding.productId),
        price: { currency: 'USD', amountMinor: binding.amountMinor },
        interval,
        tariffs: {
            storage: retailTariff(entry.usageTariffs.storage, entry.catalogVersion),
            transcription: retailTariff(entry.usageTariffs.transcription, entry.catalogVersion),
        },
        allowance,
    };
}

function publicPlan(entry: CatalogPlanEntry, purchasable: boolean): PublicPlan {
    const plan = entry.plan;
    const usagePricing = usagePricePresentation(plan.interval === 'lifetime' ? 'lifetime' : 'recurring', entry.usageTariffs);
    return { id: plan._id.toString(), key: plan.key, name: plan.name, description: plan.description || '', price: plan.price,
        currency: plan.currency, interval: plan.interval, features: plan.features,
        isPurchasable: purchasable && usagePricing.ready, catalogVersion: entry.catalogVersion, storageBytes: plan.limits.storage,
        weightedMinutes: plan.limits.transcription / 60, usagePricing };
}

function availablePlans(bundle: BillingCatalogBundle) {
    return bundle.plans.filter(entry => entry.plan.isActive && !entry.plan.isDefault && !entry.plan.archivedAt)
        .sort((a, b) => a.plan.price - b.plan.price || a.plan.name.localeCompare(b.plan.name));
}

export async function readLegacyPublicPlans(db: Db, strict: boolean): Promise<PublicPlan[]> {
    const bundle = await getActiveCatalogBundle(db);
    if (!bundle) return [];
    return Promise.all(availablePlans(bundle).map(async entry => {
        try { await assertPublishedPlan(entry.plan, db); }
        catch (error) {
            // Static publication must not turn an incomplete read into a new snapshot.
            if (strict) throw error;
            return publicPlan(entry, false);
        }
        return publicPlan(entry, true);
    }));
}

export async function readLegacyDodoOffers(db: Db, scope: ProviderScope, bindings: TestDodoOfferBinding[]) {
    if (!bindings.length || scope.provider !== 'dodo' || scope.environment !== 'test') return [];
    const bundle = await getActiveCatalogBundle(db);
    if (!bundle || bundle.livemode) return [];
    const offers = availablePlans(bundle).flatMap(entry => {
        const binding = bindings.find(binding => entry.plan.key === binding.planKey && entry.catalogVersion === binding.catalogVersion);
        if (!binding) return [];
        try { return [{ entry, terms: configuredDodoOffer(bundle, entry, scope, binding) }]; }
        catch { return []; }
    });
    return Promise.all(offers.map(async ({ entry, terms }) => {
        const archived = await db.collection<PublishedCatalog>('billing_catalog_versions').findOne({
            _id: entry.catalogVersion, bundleId: bundle._id,
        });
        const verified = archived?.publishedAt instanceof Date && Number.isFinite(archived.publishedAt.valueOf())
            && isDeepStrictEqual(archived.plan, entry.plan) && isDeepStrictEqual(archived.usageTariffs, entry.usageTariffs);
        return { terms, view: publicPlan(entry, verified) };
    }));
}

import 'server-only';
import type { Db } from 'mongodb';
import { readOfferPublication, findPublishedOffer } from '@/lib/billing/offer-catalog';
import { PaymentProviderError, type PaymentProviderAdapter, type ProviderScope } from '@/lib/billing/providers/contract';
import { type LocalLaunchFeatures } from '@/lib/billing/launch-acceptance';
import { dodoConnectionRequested, dodoCustomerPortalEnabled, type DodoSettings } from './dodo-settings';
import { createDodoSettlementAdapter, initializeReviewedDodoAdapter, initializeTestDodoAdapter, scopedDodoConfiguration } from './provider-resolver';
export { createDodoSettlementAdapter } from './provider-resolver';
export { dodoCustomerPortalEnabled, getDodoCatalogScope } from './dodo-settings';

type Publication = Awaited<ReturnType<typeof readOfferPublication>>;

export interface ConfiguredDodoRuntime {
    adapter: PaymentProviderAdapter;
    scope: ProviderScope;
    publication: Publication;
    collectionEnabled: boolean;
    /** Readiness for new base checkout. Settlement for existing payments remains available when checkout is paused. */
    collectionStatus: 'ready' | 'paused' | 'publication_required' | 'acceptance_required';
    portalEnabled: boolean;
    acceptance?: ReturnType<typeof initializeReviewedDodoAdapter>['acceptance'];
}

export async function loadConfiguredDodoRuntime(db: Db, settings: DodoSettings = process.env): Promise<ConfiguredDodoRuntime | null> {
    if (!dodoConnectionRequested(settings)) return null;
    const settlement = createDodoSettlementAdapter(settings);
    const scope = settlement.scope;
    const runtime: ConfiguredDodoRuntime = {
        adapter: settlement, scope, publication: null, collectionEnabled: false, collectionStatus: 'publication_required',
        portalEnabled: false,
    };
    try { runtime.publication = await readOfferPublication(db, scope); }
    catch { return runtime; }
    if (scope.environment === 'test') {
        const portalEnabled = dodoCustomerPortalEnabled(settings);
        const ready = Boolean(runtime.publication?.offers.length);
        return {
            ...runtime, adapter: initializeTestDodoAdapter(scope, settings, { customerPortalEnabled: portalEnabled }),
            collectionEnabled: ready, collectionStatus: ready ? 'ready' : 'publication_required', portalEnabled,
        };
    }
    if (settings.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED !== 'true') return { ...runtime, collectionStatus: 'paused' };
    const publication = runtime.publication;
    if (!publication) return runtime;
    const features: LocalLaunchFeatures = {
        customerPortal: dodoCustomerPortalEnabled(settings),
        lifetimeUsageProductId: publication.offers.find(offer => offer.interval === 'lifetime')?.lifetimeUsageProductId,
        ...(publication.storageAddons?.length ? { storageAddonRenewals: true } : {}),
    };
    try {
        const productIds = [...publication.bindings.map(binding => binding.productId),
            ...publication.offers.map(offer => offer.lifetimeUsageProductId)].filter(Boolean);
        const versions = new Set(publication.offers.map(offer => offer.catalogVersion));
        if (productIds.length !== new Set(productIds).size || !publication.offers.length || versions.size !== publication.offers.length
            || publication.bindings.length !== publication.offers.length || publication.bindings.some(binding => !versions.has(binding.offerVersion))) {
            throw new Error('The accepted offer catalog and authorization products must have distinct bindings.');
        }
        const terms = publication.offers.map(offer => findPublishedOffer(publication, offer.planKey, offer.catalogVersion));
        const offers = terms.filter(offer => offer.interval === 'lifetime').map(({ offer, price }) => ({ offer, price, purpose: 'lifetime' as const }));
        const postpaidOffers = terms.flatMap(({ offer, interval, price, lifetimeUsageOffer }) => interval === 'month'
            ? [{ offer, price, interval: 'month' as const, mandateOnly: false }]
            : lifetimeUsageOffer ? [{ offer: lifetimeUsageOffer, price: { currency: price.currency, amountMinor: 0 },
                interval: 'month' as const, mandateOnly: true }] : []);
        const { adapter, acceptance } = initializeReviewedDodoAdapter(scope, {
            enabled: true, evidence: JSON.parse(settings.DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON || 'null'),
            publication: { publicationId: publication._id, bindings: publication.bindings, features },
            configured: { ...scopedDodoConfiguration(scope, settings), customerPortalEnabled: features.customerPortal,
                collectionPolicy: { offers, postpaidOffers } },
        });
        return { ...runtime, adapter, acceptance, collectionEnabled: true, collectionStatus: 'ready', portalEnabled: features.customerPortal };
    } catch {
        return { ...runtime, collectionStatus: 'acceptance_required' };
    }
}

export function matchesConfiguredDodoScope(runtime: ConfiguredDodoRuntime | null, expectedScope?: ProviderScope): runtime is ConfiguredDodoRuntime {
    return Boolean(runtime && (!expectedScope || (runtime.scope.provider === expectedScope.provider
        && runtime.scope.merchantAccount === expectedScope.merchantAccount && runtime.scope.environment === expectedScope.environment)));
}

export function assertConfiguredDodoScope(runtime: ConfiguredDodoRuntime | null, expectedScope?: ProviderScope): asserts runtime is ConfiguredDodoRuntime {
    if (!matchesConfiguredDodoScope(runtime, expectedScope)) {
        throw new PaymentProviderError('unsupported', 'The payment connection does not match the saved Dodo Payments account.');
    }
}

export async function createConfiguredDodoAdapter(db: Db, options: { scope?: ProviderScope; requireCollection?: boolean; settings?: DodoSettings } = {}) {
    const runtime = await loadConfiguredDodoRuntime(db, options.settings);
    assertConfiguredDodoScope(runtime, options.scope);
    if (options.requireCollection && !runtime.collectionEnabled) throw new PaymentProviderError('unsupported', 'New Dodo Payments collection is paused.');
    return runtime.adapter;
}

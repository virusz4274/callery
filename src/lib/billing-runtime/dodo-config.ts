import 'server-only';
import { z } from 'zod';
import type { Db } from 'mongodb';
import { readOfferPublication, findPublishedOffer } from '@/lib/billing/offer-catalog';
import type { LocalBillingOffer } from '@/lib/billing/local-account';
import type { PublicPlan } from '@/lib/billing/public-types';
import { PaymentProviderError, type PaymentProviderAdapter, type ProviderScope } from '@/lib/billing/providers/contract';
import { createDodoAdapter } from '@/lib/billing/providers/dodo';
import { assertLocalWalletRefundsAccepted, type LocalLaunchFeatures } from '@/lib/billing/launch-acceptance';
import { dodoConnectionRequested, dodoCustomerPortalEnabled, dodoScheduledPlanChangesEnabled, type DodoSettings } from './dodo-settings';
import { createDodoSettlementAdapter, initializeReviewedDodoAdapter, initializeTestDodoAdapter, scopedDodoConfiguration } from './provider-resolver';
export { createDodoSettlementAdapter } from './provider-resolver';
export { dodoCustomerPortalEnabled, getDodoCatalogScope } from './dodo-settings';

const RemoteId = z.string().regex(/^[\w-]{1,200}$/);
const Binding = z.object({
    planKey: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    catalogVersion: z.string().min(1).max(200),
    productId: RemoteId,
    amountMinor: z.number().int().positive().max(2_147_483_647),
}).strict();
const Bindings = z.array(Binding).max(40);
export type TestDodoOfferBinding = z.infer<typeof Binding>;

type Publication = Awaited<ReturnType<typeof readOfferPublication>>;

export interface ConfiguredDodoRuntime {
    adapter: PaymentProviderAdapter;
    scope: ProviderScope;
    publication: Publication;
    legacyTestOffers?: { terms: LocalBillingOffer; view: PublicPlan }[];
    collectionEnabled: boolean;
    /** Readiness for new base checkout. Owned wallet and recovery operations have their own gates. */
    collectionStatus: 'ready' | 'paused' | 'publication_required' | 'acceptance_required';
    manualWalletProduct?: string;
    automaticTopupProduct?: string;
    planChangesEnabled: boolean;
    portalEnabled: boolean;
    acceptance?: ReturnType<typeof initializeReviewedDodoAdapter>['acceptance'];
}

export function createDodoWalletRefundAdapter(settings: DodoSettings = process.env, scope: ProviderScope) {
    const configured = scopedDodoConfiguration(scope, settings);
    if (scope.environment === 'test') return createDodoAdapter({ ...configured, newCollectionEnabled: false });
    let evidence: unknown;
    try { evidence = JSON.parse(settings.DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON ?? 'null'); }
    catch { evidence = null; }
    const walletRefundPolicy = assertLocalWalletRefundsAccepted(evidence, { scope,
        appOrigin: configured.appOrigin, paymentBrandId: configured.brandId });
    return createDodoAdapter({ ...configured, newCollectionEnabled: false, walletRefundPolicy });
}

function productWhenEnabled(enabled: string | undefined, id: string | undefined) {
    const product = RemoteId.safeParse(id?.trim());
    return enabled === 'true' && product.success ? product.data : undefined;
}

export async function loadConfiguredDodoRuntime(db: Db, settings: DodoSettings = process.env): Promise<ConfiguredDodoRuntime | null> {
    if (!dodoConnectionRequested(settings)) return null;
    const settlement = createDodoSettlementAdapter(settings);
    const scope = settlement.scope;
    const runtime: ConfiguredDodoRuntime = {
        adapter: settlement, scope, publication: null, collectionEnabled: false, collectionStatus: 'publication_required',
        planChangesEnabled: false, portalEnabled: false,
    };
    try { runtime.publication = await readOfferPublication(db, scope); }
    catch { return runtime; }
    if (scope.environment === 'test') {
        const manualWalletProduct = productWhenEnabled(settings.DODO_PAYMENTS_TEST_MANUAL_TOPUPS_ENABLED, settings.DODO_PAYMENTS_TEST_WALLET_PRODUCT_ID);
        const automaticTopupProduct = productWhenEnabled(settings.DODO_PAYMENTS_TEST_AUTOMATIC_TOPUPS_ENABLED, settings.DODO_PAYMENTS_TEST_MANDATE_PRODUCT_ID);
        const portalEnabled = dodoCustomerPortalEnabled(settings);
        let legacyTestOffers: ConfiguredDodoRuntime['legacyTestOffers'];
        if (!runtime.publication) {
            try {
                const bindings = readTestDodoBindings(settings);
                if (bindings.length) {
                    const { readLegacyDodoOffers } = await import('./legacy-public-plans');
                    legacyTestOffers = await readLegacyDodoOffers(db, scope, bindings);
                }
            } catch {
                // Unavailable compatibility terms cannot authorize new checkout.
            }
        }
        const ready = runtime.publication?.offers.length || legacyTestOffers?.some(offer => offer.view.isPurchasable);
        return {
            ...runtime, adapter: initializeTestDodoAdapter(scope, settings, {
                manualWalletTopupsEnabled: Boolean(manualWalletProduct), automaticTopupsEnabled: Boolean(automaticTopupProduct),
                customerPortalEnabled: portalEnabled,
            }), collectionEnabled: true, collectionStatus: ready ? 'ready' : 'publication_required',
            legacyTestOffers,
            manualWalletProduct, automaticTopupProduct, planChangesEnabled: dodoScheduledPlanChangesEnabled(settings), portalEnabled,
        };
    }
    if (settings.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED !== 'true') return { ...runtime, collectionStatus: 'paused' };
    const publication = runtime.publication;
    if (!publication) return runtime;
    const manualWalletProduct = productWhenEnabled(settings.DODO_PAYMENTS_LIVE_MANUAL_TOPUPS_ENABLED, settings.DODO_PAYMENTS_LIVE_WALLET_PRODUCT_ID);
    const automaticTopupProduct = productWhenEnabled(settings.DODO_PAYMENTS_LIVE_AUTOMATIC_TOPUPS_ENABLED, settings.DODO_PAYMENTS_LIVE_MANDATE_PRODUCT_ID);
    const features: LocalLaunchFeatures = { manualWalletProductId: manualWalletProduct ?? null,
        automaticTopupProductId: automaticTopupProduct ?? null, customerPortal: dodoCustomerPortalEnabled(settings),
        scheduledPlanChanges: dodoScheduledPlanChangesEnabled(settings) };
    try {
        if ((settings.DODO_PAYMENTS_LIVE_MANUAL_TOPUPS_ENABLED === 'true' && !manualWalletProduct)
            || (settings.DODO_PAYMENTS_LIVE_AUTOMATIC_TOPUPS_ENABLED === 'true' && !automaticTopupProduct)) {
            throw new Error('An enabled usage funding feature needs its reviewed product.');
        }
        const productIds = [...publication.bindings.map(binding => binding.productId), manualWalletProduct, automaticTopupProduct].filter(Boolean);
        const versions = new Set(publication.offers.map(offer => offer.catalogVersion));
        if (productIds.length !== new Set(productIds).size || !publication.offers.length || versions.size !== publication.offers.length
            || publication.bindings.length !== publication.offers.length || publication.bindings.some(binding => !versions.has(binding.offerVersion))) {
            throw new Error('The accepted offer catalog and funding products must have distinct bindings.');
        }
        const offers = publication.offers.map(offer => {
            const terms = findPublishedOffer(publication, offer.planKey, offer.catalogVersion);
            const interval = terms.interval === 'lifetime' ? undefined : terms.interval;
            return { offer: terms.offer, price: terms.price, purpose: interval ? 'subscription' as const : 'lifetime' as const, interval };
        });
        const { adapter, acceptance } = initializeReviewedDodoAdapter(scope, {
            enabled: true, evidence: JSON.parse(settings.DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON || 'null'),
            publication: { publicationId: publication._id, bindings: publication.bindings, features },
            configured: { ...scopedDodoConfiguration(scope, settings), manualWalletTopupsEnabled: Boolean(manualWalletProduct),
                automaticTopupsEnabled: Boolean(automaticTopupProduct), customerPortalEnabled: features.customerPortal,
                collectionPolicy: { offers, walletProductId: manualWalletProduct, mandateProductId: automaticTopupProduct,
                    scheduledPlanChanges: features.scheduledPlanChanges } },
        });
        return { ...runtime, adapter, acceptance, manualWalletProduct, automaticTopupProduct, collectionEnabled: true, collectionStatus: 'ready',
            planChangesEnabled: features.scheduledPlanChanges, portalEnabled: features.customerPortal };
    } catch {
        return { ...runtime, collectionStatus: 'acceptance_required' };
    }
}

export function assertConfiguredDodoScope(runtime: ConfiguredDodoRuntime | null, expectedScope?: ProviderScope): asserts runtime is ConfiguredDodoRuntime {
    if (!runtime || (expectedScope && (expectedScope.provider !== runtime.scope.provider
        || expectedScope.merchantAccount !== runtime.scope.merchantAccount || expectedScope.environment !== runtime.scope.environment))) {
        throw new PaymentProviderError('unsupported', 'The payment connection does not match the saved Dodo Payments account.');
    }
}

export async function createConfiguredDodoAdapter(db: Db, options: { scope?: ProviderScope; requireCollection?: boolean; settings?: DodoSettings } = {}) {
    const runtime = await loadConfiguredDodoRuntime(db, options.settings);
    assertConfiguredDodoScope(runtime, options.scope);
    if (options.requireCollection && !runtime.collectionEnabled) throw new PaymentProviderError('unsupported', 'New Dodo Payments collection is paused.');
    return runtime.adapter;
}

function readTestDodoBindings(settings: DodoSettings): TestDodoOfferBinding[] {
    let value: unknown;
    try { value = JSON.parse(settings.DODO_PAYMENTS_TEST_OFFER_BINDINGS_JSON || '[]'); }
    catch { throw new PaymentProviderError('invalid_request', 'Dodo test offer bindings are invalid.'); }
    const parsed = Bindings.safeParse(value);
    if (!parsed.success) throw new PaymentProviderError('invalid_request', 'Dodo test offer bindings are invalid.');
    const bindings = parsed.data;
    if (new Set(bindings.map(binding => JSON.stringify([binding.planKey, binding.catalogVersion]))).size !== bindings.length) {
        throw new PaymentProviderError('invalid_request', 'Dodo test offer bindings contain a duplicate offer version.');
    }
    return bindings;
}

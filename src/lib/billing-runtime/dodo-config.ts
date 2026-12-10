import 'server-only';
import type { Db } from 'mongodb';
import { findPublishedOffer, readOfferPublication } from '@/lib/billing/offer-catalog';
import { PaymentProviderError, type ExternalReference, type PaymentProviderAdapter, type ProviderScope } from '@/lib/billing/providers/contract';
import { createDodoAdapter, type DodoCollectionPolicy } from '@/lib/billing/providers/dodo';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { dodoConnectionRequested, readDodoConnectionSettings, type DodoSettings } from './dodo-settings';
import { scopedDodoConfiguration } from './provider-resolver';
import type { BillingCollectionStatus } from './worker-connection';

export { createDodoSettlementAdapter } from './provider-resolver';
export { getDodoCatalogScope } from './dodo-settings';

type Publication = NonNullable<Awaited<ReturnType<typeof readOfferPublication>>>;

export interface ConfiguredDodoRuntime {
    adapter: PaymentProviderAdapter;
    scope: ProviderScope;
    publication: Publication | null;
    collectionEnabled: boolean;
    /** Readiness for new collection. Previously submitted payments keep settling while paused. */
    collectionStatus: BillingCollectionStatus;
    portalEnabled: boolean;
}

function collectionOffers(publication: Publication): Pick<DodoCollectionPolicy, 'lifetimeOffers' | 'postpaidOffers'> {
    const terms = publication.offers.map(offer => findPublishedOffer(publication, offer.planKey, offer.catalogVersion));
    const lifetimeOffers = terms.filter(term => term.interval === 'lifetime').map(({ offer, price }) => ({ offer, price }));
    const postpaidOffers = terms.flatMap(({ offer, interval, price, lifetimeUsageOffer }) => interval === 'month'
        ? [{ offer, price, interval: 'month' as const, mandateOnly: false }]
        : lifetimeUsageOffer ? [{ offer: lifetimeUsageOffer, price: { currency: price.currency, amountMinor: 0 },
            interval: 'month' as const, mandateOnly: true }] : []);
    return { lifetimeOffers, postpaidOffers };
}

async function hasSavedLifetimeOffer(db: Db, customer: ExternalReference<'customer'>, offer: ExternalReference<'offer'>) {
    try {
        return Boolean(await db.collection<User>(Collections.USERS).findOne({
            'localBilling.source': 'lifetime', 'localBilling.terms.postpaid': true,
            'localBilling.customer.provider': customer.provider, 'localBilling.customer.merchantAccount': customer.merchantAccount,
            'localBilling.customer.environment': customer.environment, 'localBilling.customer.id': customer.id,
            'localBilling.lifetimeUsageOffer.provider': offer.provider, 'localBilling.lifetimeUsageOffer.merchantAccount': offer.merchantAccount,
            'localBilling.lifetimeUsageOffer.environment': offer.environment, 'localBilling.lifetimeUsageOffer.id': offer.id,
        }, { projection: { _id: 1 } }));
    } catch {
        throw new PaymentProviderError('preflight_failed', 'The saved Lifetime authorization product could not be verified.');
    }
}

export async function loadConfiguredDodoRuntime(db: Db, settings: DodoSettings = process.env): Promise<ConfiguredDodoRuntime | null> {
    if (!dodoConnectionRequested(settings)) return null;
    const configured = scopedDodoConfiguration(settings);
    const settlement = createDodoAdapter(configured);
    const scope = settlement.scope;
    const collectionRequested = settings.DODO_PAYMENTS_COLLECTION_ENABLED === 'true';
    const publication = await readOfferPublication(db, scope).catch(() => null);
    if (!collectionRequested || !publication) {
        return { adapter: settlement, scope, publication, collectionEnabled: false,
            collectionStatus: collectionRequested ? 'publication_required' : 'paused', portalEnabled: false };
    }

    const portalEnabled = settings.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED === 'true';
    const adapter = createDodoAdapter({ ...configured, collectionPolicy: {
        ...collectionOffers(publication),
        customerPortalEnabled: portalEnabled,
        hasSavedLifetimeOffer: (customer, offer) => hasSavedLifetimeOffer(db, customer, offer),
        beforeSubmit: async operation => {
            const active = await readOfferPublication(db, scope).catch(() => null);
            const current = readDodoConnectionSettings(settings);
            if (settings.DODO_PAYMENTS_COLLECTION_ENABLED !== 'true'
                || (operation === 'portal' && settings.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED !== 'true')) {
                throw new PaymentProviderError('preflight_failed', 'New Dodo Payments collection is paused.');
            }
            if (!current || current.environment !== scope.environment || current.merchantAccount !== scope.merchantAccount
                || current.brandId !== configured.brandId || current.appOrigin !== configured.appOrigin
                || current.apiKey !== configured.apiKey || current.webhookSecret !== configured.webhookSecret) {
                throw new PaymentProviderError('preflight_failed', 'The Dodo Payments connection changed before submission.');
            }
            if (active?._id !== publication._id) {
                throw new PaymentProviderError('preflight_failed', 'The verified Dodo offer publication changed before submission.');
            }
        },
    } });
    return { adapter, scope, publication, collectionEnabled: true, collectionStatus: 'ready', portalEnabled };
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

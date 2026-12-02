import 'server-only';
import { createDodoAdapter } from '@/lib/billing/providers/dodo';
import { PaymentProviderError, type PaymentProviderAdapter, type ProviderScope } from '@/lib/billing/providers/contract';
import { assertLocalLaunchAccepted, type LocalLaunchTarget } from '@/lib/billing/launch-acceptance';
import { DODO_LIVE_APP_ORIGIN, getDodoCatalogScope } from './dodo-settings';

type Settings = Readonly<Record<string, string | undefined>>;
type DodoConfig = Parameters<typeof createDodoAdapter>[0];

type TestFeatures = Pick<DodoConfig, 'customerPortalEnabled' | 'newCollectionEnabled'>;

type ReviewedLaunch = {
    enabled: true;
    publication: Pick<LocalLaunchTarget, 'publicationId' | 'bindings' | 'features'>;
    evidence: unknown;
    configured: Omit<DodoConfig, 'environment'>;
};

export function scopedDodoConfiguration(scope: ProviderScope, settings: Settings): DodoConfig {
    const configuredScope = getDodoCatalogScope(settings);
    if (!configuredScope || scope.provider !== 'dodo' || scope.environment !== configuredScope.environment
        || scope.merchantAccount !== configuredScope.merchantAccount) {
        throw new PaymentProviderError('unsupported', scope.environment === 'test'
            ? 'Dodo test billing requires a matching merchant, test key and isolated app origin.'
            : 'Dodo live billing requires explicit enablement, a matching merchant, live key and production app origin.');
    }
    const appOrigin = new URL(settings.NEXT_PUBLIC_APP_URL!).origin;
    return {
        environment: scope.environment, merchantAccount: scope.merchantAccount, brandId: settings.DODO_PAYMENTS_BRAND_ID?.trim() || '',
        webhookSecret: settings.DODO_PAYMENTS_WEBHOOK_KEY?.trim() || '', apiKey: settings.DODO_PAYMENTS_API_KEY!.trim(), appOrigin,
    };
}

export function initializeTestDodoAdapter(scope: ProviderScope, settings: Settings, features: TestFeatures = {}) {
    if (scope.environment !== 'test') throw new PaymentProviderError('unsupported', 'A test key is required.');
    const configured = scopedDodoConfiguration(scope, settings);
    return createDodoAdapter({ ...configured, ...features });
}

export function createDodoSettlementAdapter(settings: Settings = process.env, expectedScope?: ProviderScope) {
    const scope = expectedScope ?? getDodoCatalogScope(settings);
    if (!scope) throw new PaymentProviderError('unsupported', 'Dodo Payments connection requires a matching app, merchant and key mode.');
    if (scope.environment === 'test') return initializeTestDodoAdapter(scope, settings, { newCollectionEnabled: false });
    return createDodoAdapter({ ...scopedDodoConfiguration(scope, settings), newCollectionEnabled: false });
}

/** Existing obligations can be read and settled with new payment collection paused. */
export async function resolveSettlementAdapter(scope: ProviderScope, settings: Settings = process.env): Promise<PaymentProviderAdapter> {
    const adapter = scope.provider === 'dodo' ? createDodoSettlementAdapter(settings, scope) : null;
    if (!adapter || adapter.scope.provider !== scope.provider || adapter.scope.merchantAccount !== scope.merchantAccount
        || adapter.scope.environment !== scope.environment) {
        throw new PaymentProviderError('unsupported', 'The payment connection is unavailable for this account.');
    }
    return adapter;
}

export function initializeReviewedDodoAdapter(scope: ProviderScope, launch?: ReviewedLaunch) {
    if (scope.provider !== 'dodo' || scope.environment !== 'live' || !launch || launch.enabled !== true
        || launch.configured.merchantAccount !== scope.merchantAccount
        || !/^dodo_live_[\w.-]+$/.test(launch.configured.apiKey) || launch.configured.appOrigin !== DODO_LIVE_APP_ORIGIN) {
        throw new PaymentProviderError('unsupported', 'Live Dodo billing is unavailable until the managed launch configuration is approved.');
    }
    const acceptance = assertLocalLaunchAccepted(launch.evidence, {
        scope, appOrigin: launch.configured.appOrigin, paymentBrandId: launch.configured.brandId, ...launch.publication,
    });
    const policy = launch.configured.collectionPolicy;
    const features = launch.publication.features;
    if (policy) {
        const acceptedProducts = new Set(launch.publication.bindings.map(binding => binding.productId));
        const lifetimeUsage = features.lifetimeUsageProductId;
        const postpaid = policy.postpaidOffers ?? [];
        const bound = [...policy.offers, ...postpaid.filter(offer => !offer.mandateOnly)];
        const setup = postpaid.filter(offer => offer.mandateOnly);
        const matchingScope = ({ offer }: (typeof bound)[number]) => offer.kind === 'offer' && offer.provider === scope.provider
            && offer.merchantAccount === scope.merchantAccount && offer.environment === scope.environment;
        if (bound.length !== acceptedProducts.size || new Set(bound.map(offer => offer.offer.id)).size !== bound.length
            || bound.some(offer => !matchingScope(offer) || !acceptedProducts.has(offer.offer.id) || offer.price.currency !== 'USD'
                || !Number.isSafeInteger(offer.price.amountMinor) || offer.price.amountMinor <= 0)
            || setup.length !== (lifetimeUsage ? 1 : 0) || Boolean(policy.offers.length) !== Boolean(lifetimeUsage)
            || setup.some(offer => !matchingScope(offer) || offer.offer.id !== lifetimeUsage || acceptedProducts.has(offer.offer.id)
                || offer.price.currency !== 'USD' || offer.price.amountMinor !== 0)) {
            throw new PaymentProviderError('unsupported', 'The configured postpaid Dodo products differ from verified launch acceptance.');
        }
    }
    const adapter = createDodoAdapter({ ...launch.configured, environment: 'live', newCollectionEnabled: Boolean(policy),
        collectionPolicy: policy && { ...policy, validUntil: acceptance.validUntil },
        customerPortalEnabled: Boolean(policy && features.customerPortal) });
    return { adapter, acceptance };
}

import 'server-only';
import { z } from 'zod';
import { createDodoAdapter, DODO_TEST_HOSTED_INVOICE_ORIGINS } from '@/lib/billing/providers/dodo';
import { PaymentProviderError, type PaymentProviderAdapter, type ProviderScope } from '@/lib/billing/providers/contract';
import { assertLocalLaunchAccepted, type LocalLaunchTarget } from '@/lib/billing/launch-acceptance';
import { DODO_LIVE_APP_ORIGIN, getDodoCatalogScope } from './dodo-settings';

type Settings = Readonly<Record<string, string | undefined>>;
type DodoConfig = Parameters<typeof createDodoAdapter>[0];

interface TestFeatures {
    manualWalletTopupsEnabled?: boolean;
    automaticTopupsEnabled?: boolean;
    customerPortalEnabled?: boolean;
    newCollectionEnabled?: boolean;
}

const TestUpgradeAcceptance = z.strictObject({
    schemaVersion: z.literal(1),
    scope: z.strictObject({ provider: z.literal('dodo'), environment: z.literal('test'), merchantAccount: z.string() }),
    appOrigin: z.string(), paymentBrandId: z.string(),
    hostedInvoiceOrigin: z.enum(DODO_TEST_HOSTED_INVOICE_ORIGINS),
    reviewedAt: z.iso.datetime({ offset: true }), evidenceReference: z.string().trim().min(1).max(200),
    checks: z.strictObject({
        fixedUsdGross: z.literal(true), manualCollectionOnly: z.literal(true), hostedDeadlineAndVoid: z.literal(true),
        scopedCashSettlement: z.literal(true), noChargeSwitchSameRenewal: z.literal(true),
    }),
});

function readTestUpgradeAcceptance(settings: Settings, configured: DodoConfig): DodoConfig['upgradeInvoiceAcceptance'] {
    let value: unknown;
    try { value = JSON.parse(settings.DODO_PAYMENTS_TEST_IMMEDIATE_UPGRADES_ACCEPTANCE_JSON ?? 'null'); }
    catch { return; }
    const parsed = TestUpgradeAcceptance.safeParse(value);
    if (!parsed.success) return;
    const acceptance = parsed.data;
    if (configured.environment !== 'test' || acceptance.scope.merchantAccount !== configured.merchantAccount
        || acceptance.appOrigin !== configured.appOrigin || acceptance.paymentBrandId !== configured.brandId
        || Date.parse(acceptance.reviewedAt) > Date.now()) return;
    return { hostedInvoiceOrigin: acceptance.hostedInvoiceOrigin };
}

type ReviewedLaunch = {
    enabled: true;
    publication: Pick<LocalLaunchTarget, 'publicationId' | 'bindings' | 'features' | 'engine'>;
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
    return createDodoAdapter({ ...configured, ...features, upgradeInvoiceAcceptance: readTestUpgradeAcceptance(settings, configured) });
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
    if (policy && launch.publication.engine === 'dodo_postpaid') {
        const acceptedProducts = new Set(launch.publication.bindings.map(binding => binding.productId));
        const lifetimeUsage = features?.lifetimeUsageProductId;
        const postpaid = policy.postpaidOffers ?? [];
        const bound = [...policy.offers, ...postpaid.filter(offer => !offer.mandateOnly)];
        const setup = postpaid.filter(offer => offer.mandateOnly);
        const matchingScope = ({ offer }: (typeof bound)[number]) => offer.kind === 'offer' && offer.provider === scope.provider
            && offer.merchantAccount === scope.merchantAccount && offer.environment === scope.environment;
        if (!features || features.manualWalletProductId !== null || features.automaticTopupProductId !== null || features.scheduledPlanChanges
            || policy.walletProductId || policy.mandateProductId || policy.scheduledPlanChanges || bound.length !== acceptedProducts.size
            || new Set(bound.map(offer => offer.offer.id)).size !== bound.length
            || bound.some(offer => !matchingScope(offer) || !acceptedProducts.has(offer.offer.id) || offer.price.currency !== 'USD'
                || !Number.isSafeInteger(offer.price.amountMinor) || offer.price.amountMinor <= 0)
            || policy.offers.some(offer => offer.purpose !== 'lifetime' || offer.interval || offer.usageMeters)
            || postpaid.some(offer => offer.interval !== 'month') || setup.length !== (lifetimeUsage ? 1 : 0)
            || Boolean(policy.offers.length) !== Boolean(lifetimeUsage)
            || setup.some(offer => !matchingScope(offer) || offer.offer.id !== lifetimeUsage || acceptedProducts.has(offer.offer.id)
                || offer.price.currency !== 'USD' || offer.price.amountMinor !== 0)) {
            throw new PaymentProviderError('unsupported', 'The configured postpaid Dodo products differ from verified launch acceptance.');
        }
    } else if (policy) {
        const acceptedProducts = new Set(launch.publication.bindings.map(binding => binding.productId));
        if (features?.lifetimeUsageProductId) {
            if (acceptedProducts.has(features.lifetimeUsageProductId) || launch.publication.engine !== 'dodo_metered') {
                throw new PaymentProviderError('unsupported', 'The Lifetime usage product needs a distinct reviewed binding.');
            }
            acceptedProducts.add(features.lifetimeUsageProductId);
        }
        const fundingProducts = [policy.walletProductId, policy.mandateProductId].filter((id): id is string => Boolean(id));
        if (!features || policy.offers.length !== acceptedProducts.size
            || new Set(policy.offers.map(offer => offer.offer.id)).size !== acceptedProducts.size
            || policy.offers.some(offer => !acceptedProducts.has(offer.offer.id) || offer.offer.provider !== scope.provider
                || offer.offer.merchantAccount !== scope.merchantAccount || offer.offer.environment !== scope.environment
                || offer.offer.kind !== 'offer' || (offer.purpose === 'lifetime' ? offer.interval !== undefined : !offer.interval)
                || offer.price.currency !== 'USD' || !Number.isSafeInteger(offer.price.amountMinor)
                || (offer.offer.id === features.lifetimeUsageProductId
                    ? offer.price.amountMinor !== 0 || offer.purpose !== 'subscription' || offer.interval !== 'month' || !offer.usageMeters
                    : offer.price.amountMinor <= 0))
            || fundingProducts.some(id => acceptedProducts.has(id)) || fundingProducts.length !== new Set(fundingProducts).size
            || policy.walletProductId !== (features.manualWalletProductId ?? undefined)
            || policy.mandateProductId !== (features.automaticTopupProductId ?? undefined)
            || policy.scheduledPlanChanges !== features.scheduledPlanChanges) {
            throw new PaymentProviderError('unsupported', 'The configured Dodo payment products differ from verified launch acceptance.');
        }
    }
    const adapter = createDodoAdapter({ ...launch.configured, environment: 'live', newCollectionEnabled: Boolean(policy),
        collectionPolicy: policy && { ...policy, validUntil: acceptance.validUntil },
        manualWalletTopupsEnabled: Boolean(policy?.walletProductId), automaticTopupsEnabled: Boolean(policy?.mandateProductId),
        customerPortalEnabled: Boolean(policy && features?.customerPortal) });
    return { adapter, acceptance };
}

import type { ProviderScope } from '@/lib/billing/providers/contract';

export type DodoSettings = Readonly<Record<string, string | undefined>>;
export const DODO_LIVE_APP_ORIGIN = 'https://app.getcallery.com';

export function dodoConnectionRequested(settings: DodoSettings = process.env): boolean {
    return Boolean(settings.DODO_PAYMENTS_API_KEY?.trim()) || settings.DODO_PAYMENTS_LIVE_ENABLED === 'true';
}

export function getDodoCatalogScope(settings: DodoSettings = process.env): ProviderScope | null {
    const merchant = settings.DODO_PAYMENTS_BUSINESS_ID?.trim();
    const apiKey = settings.DODO_PAYMENTS_API_KEY?.trim() || '';
    const app = URL.parse(settings.NEXT_PUBLIC_APP_URL || '');
    if (!merchant || !/^[\w-]{1,200}$/.test(merchant) || !app || app.protocol !== 'https:' || app.username || app.password) return null;
    if (settings.DODO_PAYMENTS_LIVE_ENABLED === 'true') {
        if (app.origin !== DODO_LIVE_APP_ORIGIN || !/^dodo_live_[\w.-]+$/.test(apiKey)) return null;
        return { provider: 'dodo', merchantAccount: merchant, environment: 'live' };
    }
    if (!/^dodo_test_[\w.-]+$/.test(apiKey) || ['app.getcallery.com', 'getcallery.com'].includes(app.hostname)) return null;
    return { provider: 'dodo', merchantAccount: merchant, environment: 'test' };
}

/** A configuration hint. Routes still check live publication and launch evidence. */
export function dodoCustomerPortalEnabled(settings: DodoSettings = process.env): boolean {
    const environment = getDodoCatalogScope(settings)?.environment;
    return environment === 'test' ? settings.DODO_PAYMENTS_TEST_PORTAL_REVIEWED === 'true'
        : environment === 'live' && settings.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED === 'true' && settings.DODO_PAYMENTS_LIVE_PORTAL_REVIEWED === 'true';
}

export function dodoScheduledPlanChangesEnabled(settings: DodoSettings = process.env): boolean {
    const environment = getDodoCatalogScope(settings)?.environment;
    return environment === 'test' ? settings.DODO_PAYMENTS_TEST_PLAN_CHANGES_ENABLED === 'true'
        : environment === 'live' && settings.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED === 'true' && settings.DODO_PAYMENTS_LIVE_PLAN_CHANGES_ENABLED === 'true';
}

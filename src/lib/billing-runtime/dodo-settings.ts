import type { ProviderScope } from '@/lib/billing/providers/contract';
import { getDodoAppOrigin, parseDodoMode } from './dodo-deployment.mjs';

export type DodoSettings = Readonly<Record<string, string | undefined>>;
const DODO_ID = /^[\w-]{1,200}$/;

export function dodoConnectionRequested(settings: DodoSettings = process.env): boolean {
    return parseDodoMode(settings.DODO_PAYMENTS_MODE) !== 'off';
}

export function readDodoConnectionSettings(settings: DodoSettings) {
    const environment = parseDodoMode(settings.DODO_PAYMENTS_MODE);
    if (environment !== 'test' && environment !== 'live') return null;
    const merchantAccount = settings.DODO_PAYMENTS_BUSINESS_ID?.trim() ?? '';
    const brandId = settings.DODO_PAYMENTS_BRAND_ID?.trim() ?? '';
    const apiKey = settings.DODO_PAYMENTS_API_KEY?.trim() ?? '';
    const webhookSecret = settings.DODO_PAYMENTS_WEBHOOK_KEY?.trim() ?? '';
    const secretData = webhookSecret.replace(/^whsec_/, '');
    const appOrigin = getDodoAppOrigin(settings.NEXT_PUBLIC_APP_URL, environment);
    if (!appOrigin || !DODO_ID.test(merchantAccount) || !DODO_ID.test(brandId)
        || !/^dodo_(test|live)_[\w.-]+$/.test(apiKey) || !apiKey.startsWith(`dodo_${environment}_`)
        || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(secretData) || !Buffer.from(secretData, 'base64').length) return null;
    return { environment, merchantAccount, brandId, apiKey, webhookSecret, appOrigin } as const;
}

export function getDodoCatalogScope(settings: DodoSettings = process.env): ProviderScope | null {
    const configured = readDodoConnectionSettings(settings);
    if (!configured) return null;
    return { provider: 'dodo', merchantAccount: configured.merchantAccount, environment: configured.environment };
}

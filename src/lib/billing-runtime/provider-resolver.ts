import 'server-only';
import { createDodoAdapter } from '@/lib/billing/providers/dodo';
import { PaymentProviderError, type PaymentProviderAdapter, type ProviderScope } from '@/lib/billing/providers/contract';
import { readDodoConnectionSettings, type DodoSettings } from './dodo-settings';

export function scopedDodoConfiguration(settings: DodoSettings, expectedScope?: ProviderScope) {
    const configured = readDodoConnectionSettings(settings);
    if (!configured || (expectedScope && (expectedScope.provider !== 'dodo'
        || expectedScope.environment !== configured.environment || expectedScope.merchantAccount !== configured.merchantAccount))) {
        throw new PaymentProviderError('unsupported', 'Dodo Payments requires a matching mode, app origin, business, brand, API key and webhook signing key.');
    }
    return configured;
}

export function createDodoSettlementAdapter(settings: DodoSettings = process.env, expectedScope?: ProviderScope) {
    return createDodoAdapter(scopedDodoConfiguration(settings, expectedScope));
}

/** Existing obligations can be read and settled with new payment collection paused. */
export async function resolveSettlementAdapter(scope: ProviderScope, settings: DodoSettings = process.env): Promise<PaymentProviderAdapter> {
    if (scope.provider !== 'dodo') throw new PaymentProviderError('unsupported', 'The payment connection is unavailable for this account.');
    return createDodoSettlementAdapter(settings, scope);
}

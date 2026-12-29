import type { UsagePreferences } from '../../../shared/postpaid-terms';
import { MAX_PAYMENT_PRINCIPAL_MINOR } from './amounts';
import type { User } from '../db/types';

export type { UsagePreferences };

export function parseUsagePreferences(input: unknown): UsagePreferences | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 3) return;
    const { transcription, storage, monthlyLimitMinor } = input as Partial<UsagePreferences>;
    if (typeof transcription !== 'boolean' || typeof storage !== 'boolean'
        || typeof monthlyLimitMinor !== 'number' || !Number.isSafeInteger(monthlyLimitMinor)
        || monthlyLimitMinor < (storage || transcription ? 1 : 0) || monthlyLimitMinor > MAX_PAYMENT_PRINCIPAL_MINOR) return;
    return { transcription, storage, monthlyLimitMinor };
}

export function initialBillingSettings(): User['billingSettings'] {
    return { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } };
}

export function usageEnabled(user: Pick<User, 'billingSettings'>, resource: 'transcription' | 'storage') {
    return parseUsagePreferences(user.billingSettings.usage)?.[resource] === true;
}

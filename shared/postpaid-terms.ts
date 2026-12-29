/** Retail amounts in USD cents. Only verified purchases can select a tier. */
export const USAGE_TERMS = {
    standard: { thresholdMinor: 1100, ceilingMinor: 1500 },
    pro: { thresholdMinor: 2100, ceilingMinor: 2500 },
    lifetime: { thresholdMinor: 3000, ceilingMinor: 3500 },
} as const;

export type UsagePlan = keyof typeof USAGE_TERMS;
export const STORAGE_OVERFLOW_BYTES = 20 * 1024 ** 3;

export interface UsagePreferences {
    transcription: boolean;
    storage: boolean;
    monthlyLimitMinor: number;
}

export const POSTPAID_MINIMUM_MINOR = 100;

// A balance below the payment minimum can carry into the next storage month.
export const FOUNDER_STORAGE_MAX_MINOR = USAGE_TERMS.lifetime.ceilingMinor - POSTPAID_MINIMUM_MINOR;

export function finalPostpaidChargeMinor(unpaidMinor: number) {
    return unpaidMinor < POSTPAID_MINIMUM_MINOR ? 0 : unpaidMinor;
}

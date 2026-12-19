export const POSTPAID_THRESHOLD_MINOR = 800;
export const LIFETIME_POSTPAID_THRESHOLD_MINOR = 5_000;
export const LIFETIME_POSTPAID_MONTHLY_MINIMUM_MINOR = 800;
export const POSTPAID_MINIMUM_MINOR = 100;

export function postpaidThresholdMinor(lifetime: boolean) {
    return lifetime ? LIFETIME_POSTPAID_THRESHOLD_MINOR : POSTPAID_THRESHOLD_MINOR;
}

export function postpaidMonthlyMinimumMinor(lifetime: boolean) {
    return lifetime ? LIFETIME_POSTPAID_MONTHLY_MINIMUM_MINOR : POSTPAID_MINIMUM_MINOR;
}

export function finalPostpaidChargeMinor(unpaidMinor: number) {
    return unpaidMinor < POSTPAID_MINIMUM_MINOR ? 0 : unpaidMinor;
}

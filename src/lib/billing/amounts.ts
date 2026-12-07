export const MAX_PAYMENT_PRINCIPAL_MINOR = 2_147_483_647;

/** Billing amounts and byte or duration quantities use nonnegative safe integers. */
export function assertBillingQuantity(value: number): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Billing quantities must be nonnegative safe integers.');
    return value;
}

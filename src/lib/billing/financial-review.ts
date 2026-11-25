/** A saved payment review blocks new charges and usage until reconciled. */
export function hasBlockingBillingReview(review: { reason: string } | undefined): boolean {
    return Boolean(review);
}

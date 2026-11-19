/** Customer balances and reservations are measured in integer USD microdollars. */
export interface WalletTotals {
    prepaidFundedMicros: number;
    prepaidSpentMicros: number;
    prepaidReservedMicros: number;
}

export interface WalletPrincipalLot {
    kind: 'prepaid' | 'base' | 'lifetime';
    amountMicros: number;
    creditedMicros: number;
    spentMicros?: number;
    revokedMicros?: number;
    refundHeldMicros?: number;
}

export function walletBalance(wallet: WalletTotals) {
    const { prepaidFundedMicros: fundedMicros, prepaidSpentMicros: spentMicros, prepaidReservedMicros: reservedMicros } = wallet;
    return { fundedMicros, spentMicros, reservedMicros, availableMicros: Math.max(0, fundedMicros - spentMicros - reservedMicros) };
}

export function assertWalletAmount(value: number): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Amounts must be nonnegative integer USD microdollars.');
    return value;
}

/** Apply the cumulative confirmed refund without taking money reserved for accepted work. */
export function reconcileRefundedPrincipal(wallet: WalletTotals, lot: WalletPrincipalLot, refundedMicros: number) {
    if (assertWalletAmount(refundedMicros) > lot.amountMicros) throw new Error('Refund exceeds the original prepaid principal.');
    const unspentMicros = Math.max(0, lot.amountMicros - lot.creditedMicros - (lot.spentMicros ?? 0));
    const requiredRevocation = Math.min(refundedMicros, unspentMicros);
    const previousRevocation = lot.revokedMicros ?? 0;
    const delta = Math.min(Math.max(0, requiredRevocation - previousRevocation), walletBalance(wallet).availableMicros);
    lot.revokedMicros = previousRevocation + delta;
    wallet.prepaidFundedMicros = assertWalletAmount(wallet.prepaidFundedMicros - delta);
    return { consumedMicros: Math.max(0, refundedMicros - unspentMicros), reservedMicros: Math.max(0, requiredRevocation - lot.revokedMicros) };
}

/** Spend or restore prepaid principal. Validate the full amount before changing any lot. */
export function applyPrepaidPrincipal<T extends WalletPrincipalLot>(lots: Record<string, T>, deltaMicros: number): T[] {
    if (!Number.isSafeInteger(deltaMicros)) throw new Error('Invalid prepaid principal adjustment.');
    if (deltaMicros === 0) return [];

    const entries = Object.values(lots);
    if (deltaMicros < 0) entries.reverse();
    let remaining = Math.abs(deltaMicros);
    const steps: { lot: T; spentMicros: number }[] = [];
    for (const lot of entries) {
        if (lot.kind !== 'prepaid') continue;
        const spent = lot.spentMicros ?? 0;
        const capacity = deltaMicros < 0 ? spent : Math.max(0, lot.amountMicros - lot.creditedMicros - spent
            - (lot.revokedMicros ?? 0) - (lot.refundHeldMicros ?? 0));
        const applied = Math.min(remaining, capacity);
        if (!applied) continue;
        steps.push({ lot, spentMicros: spent + Math.sign(deltaMicros) * applied });
        remaining -= applied;
        if (remaining === 0) break;
    }

    if (remaining > 0) throw new Error('Prepaid funding provenance does not cover this settlement.');
    for (const { lot, spentMicros } of steps) lot.spentMicros = spentMicros;
    return steps.map(({ lot }) => lot);
}

/** Spend from an existing reservation. Expense estimates and collection fees are separate. */
export function settleWalletReservation<T extends WalletPrincipalLot>(wallet: WalletTotals, lots: Record<string, T>, heldMicros: number, chargedMicros: number): T[] {
    assertWalletAmount(heldMicros);
    assertWalletAmount(chargedMicros);
    if (heldMicros > wallet.prepaidReservedMicros || chargedMicros > heldMicros) throw new Error('Settlement exceeds its prepaid reservation.');
    assertWalletAmount(wallet.prepaidSpentMicros + chargedMicros);

    const debitedLots = applyPrepaidPrincipal(lots, chargedMicros);
    wallet.prepaidReservedMicros -= heldMicros;
    wallet.prepaidSpentMicros += chargedMicros;
    return debitedLots;
}

import { createHash } from 'node:crypto';
import { MICROS_PER_CENT } from '@/lib/billing/catalog';
import {
    accumulateUsageCharge as accumulateRetailUsageCharge, assertUsageTariff as assertRetailUsageTariff, ATOMS_PER_CENT, ATOMS_PER_MICRO,
    ceilAtoms, createUsageAmountAccumulator as createRetailUsageAmountAccumulator, createUsageTariffSnapshot as createRetailUsageTariffSnapshot,
    minimumBillableQuantity as minimumRetailBillableQuantity, nonnegativeAtoms, quoteUsageQuantity as quoteRetailUsageQuantity,
    safeUsageAmount, type UsageAmountAccumulator as RetailUsageAmountAccumulator, type UsageTariffSnapshot as RetailUsageTariffSnapshot,
} from '@/lib/billing/usage-tariff';

export { ATOMS_PER_CENT, ATOMS_PER_MICRO, canonicalUnitAmountDecimal, ceilAtoms, formatUsdAtoms, nonnegativeAtoms, parseUnitPriceAtoms } from '@/lib/billing/usage-tariff';

/** Historical Stripe metered tariffs include the external mapping in their identity. */
export interface UsageTariffSnapshot extends RetailUsageTariffSnapshot {
    priceId: string;
    meterId: string;
    eventName: string;
    aggregation: 'sum' | 'last';
}

export interface UsageTariffPair { storage: UsageTariffSnapshot; transcription: UsageTariffSnapshot }
export interface UsageAmountAccumulator extends RetailUsageAmountAccumulator<UsageTariffSnapshot> {
    invoicedExactAtoms: string; invoicedGrossMicros: number; roundingReservedMicros: number;
}

export function createUsageTariffSnapshot(input: Omit<UsageTariffSnapshot, 'id' | 'unitPriceAtoms' | 'minimumQuantity'> & { id?: string }): UsageTariffSnapshot {
    const { unitAmountDecimal, unitPriceAtoms, minimumQuantity } = createRetailUsageTariffSnapshot(input);
    // Keep the historical field order and meter fields so existing accepted IDs remain resolvable.
    const data = { catalogVersion: input.catalogVersion, usageTier: input.usageTier, kind: input.kind, priceId: input.priceId,
        meterId: input.meterId, eventName: input.eventName, currency: input.currency, quantityUnit: input.quantityUnit, aggregation: input.aggregation,
        unitAmountDecimal, unitPriceAtoms, minimumChargeMicros: input.minimumChargeMicros, minimumQuantity };
    const snapshot = { ...data, id: input.id || createHash('sha256').update(JSON.stringify(data)).digest('hex') };
    assertUsageTariff(snapshot);
    return snapshot;
}
export function assertUsageTariff(tariff: UsageTariffSnapshot): UsageTariffSnapshot {
    if (!tariff.priceId || !tariff.meterId || !tariff.eventName
        || (tariff.kind === 'storage' ? tariff.aggregation !== 'last' : tariff.aggregation !== 'sum')) {
        throw new Error('The accepted usage tariff requires review.');
    }
    return assertRetailUsageTariff(tariff);
}
export const validateUsageTariff = assertUsageTariff;
export function sameUsageTariffRate(left: UsageTariffSnapshot, right: UsageTariffSnapshot): boolean {
    return ['priceId', 'meterId', 'eventName', 'currency', 'usageTier', 'kind', 'quantityUnit', 'aggregation', 'unitPriceAtoms'].every(key =>
        left[key as keyof UsageTariffSnapshot] === right[key as keyof UsageTariffSnapshot]);
}
export function quoteUsageQuantity(tariff: UsageTariffSnapshot, quantity: number) {
    return quoteRetailUsageQuantity(assertUsageTariff(tariff), quantity);
}

export function minimumBillableQuantity(tariff: UsageTariffSnapshot, quantity: number): number {
    return minimumRetailBillableQuantity(assertUsageTariff(tariff), quantity);
}

export function createUsageAmountAccumulator(tariff: UsageTariffSnapshot): UsageAmountAccumulator {
    return { ...createRetailUsageAmountAccumulator(assertUsageTariff(tariff)), invoicedExactAtoms: '0', invoicedGrossMicros: 0, roundingReservedMicros: 0 };
}

export function accumulateUsageCharge(bucket: UsageAmountAccumulator, quantity: number) {
    assertUsageTariff(bucket.tariff);
    return accumulateRetailUsageCharge(bucket, quantity);
}

export function usageRoundingReserve(bucket: UsageAmountAccumulator): number {
    const unbilled = nonnegativeAtoms(bucket.settledExactAtoms) - nonnegativeAtoms(bucket.invoicedExactAtoms);
    if (unbilled < BigInt(0)) throw new Error('Invoice usage exceeds its accepted source.');
    const earned = bucket.grossEarnedMicros - bucket.invoicedGrossMicros;
    return safeUsageAmount(ceilAtoms(unbilled, ATOMS_PER_CENT) * BigInt(MICROS_PER_CENT) - BigInt(earned));
}
export function applyUsageInvoiceAmount(bucket: UsageAmountAccumulator, exactAtoms: string, principalMinor: number) {
    if (!Number.isSafeInteger(principalMinor) || principalMinor < 0) throw new Error('Invalid usage invoice principal.');
    const next = nonnegativeAtoms(bucket.invoicedExactAtoms) + nonnegativeAtoms(exactAtoms);
    if (next > nonnegativeAtoms(bucket.settledExactAtoms)) throw new Error('Invoice usage has no matching uninvoiced source.');
    const nextGross = safeUsageAmount(next / ATOMS_PER_MICRO), attributedMicros = nextGross - bucket.invoicedGrossMicros;
    bucket.invoicedExactAtoms = next.toString(); bucket.invoicedGrossMicros = nextGross;
    const invoiceMicros = safeUsageAmount(BigInt(principalMinor) * BigInt(MICROS_PER_CENT));
    return { attributedMicros, deltaMicros: invoiceMicros - attributedMicros };
}

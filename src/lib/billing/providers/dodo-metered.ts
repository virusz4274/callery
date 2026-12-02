import { z } from 'zod';
import { ATOMS_PER_CENT, canonicalUnitAmountDecimal, ceilAtoms, parseUnitPriceAtoms } from '../usage-tariff';
import { NATIVE_USAGE_EVENT_NAMES, type MeteredRenewalTarget, type MeteredUsageQuantities, type UsageMeters } from './contract';

const ID = z.string().min(1).max(200).regex(/^[\w-]+$/);
const Timestamp = z.iso.datetime({ offset: true });
const Currency = z.string().regex(/^[A-Z]{3}$/);
const Units = z.number().int().nonnegative();

// Dodo specifies decimal USD cents, with five integral and 12 fractional digits.
// https://github.com/dodopayments/dodopayments-typescript/blob/main/src/resources/products/products.ts
const MeterRate = z.string().regex(/^\d{1,5}(?:\.\d{1,12})?$/);
const DodoMeterPrice = z.object({
    meter_id: ID, price_per_unit: MeterRate.nullish(), free_threshold: Units.nullish(),
    currency: Currency.optional(), credit_entitlement_id: ID.nullish(), meter_units_per_credit: z.string().nullish(),
});
export const DodoMeterDefinition = z.object({
    id: ID, business_id: ID, event_name: z.string(),
    aggregation: z.object({ type: z.string(), key: z.string().nullish() }),
    filter: z.unknown().optional(), archived_at: Timestamp.nullish(),
});
export const DodoUsageEvent = z.object({
    event_id: ID, business_id: ID, customer_id: ID, event_name: z.enum(NATIVE_USAGE_EVENT_NAMES),
    timestamp: Timestamp, metadata: z.object({ quantity: Units.positive() }).strict(),
});
export const DodoUsageHistory = z.object({
    items: z.array(z.object({
        start_date: Timestamp, end_date: Timestamp,
        meters: z.array(z.object({
            id: ID, currency: Currency, free_threshold: Units, price_per_unit: MeterRate,
            chargeable_units: z.string().regex(/^\d{1,16}(?:\.0+)?$/), consumed_units: z.string().regex(/^\d{1,16}(?:\.0+)?$/),
            total_price: z.number().int().nonnegative().max(2_147_483_647),
        })),
    })),
});

function decimalRate(value: string | null | undefined) {
    const parsed = MeterRate.safeParse(value);
    if (parsed.success && /[1-9]/.test(parsed.data)) return canonicalUnitAmountDecimal(parsed.data);
}

export function sameDodoMeterTerms(left?: UsageMeters, right?: UsageMeters) {
    if (!left || !right) return left === right;
    return (Object.keys(NATIVE_USAGE_EVENT_NAMES) as (keyof UsageMeters)[]).every(kind => {
        const rate = decimalRate(left[kind]?.unitAmountDecimal);
        return rate !== undefined && left[kind]?.meterId === right[kind]?.meterId
            && rate === decimalRate(right[kind]?.unitAmountDecimal);
    });
}

export function matchesDodoMeterPrices(prices: unknown, meters: UsageMeters, subscription = false) {
    const parsed = z.array(DodoMeterPrice).safeParse(prices);
    if (!parsed.success || parsed.data.length !== 2 || !meters.transcription || !meters.storage
        || meters.transcription.meterId === meters.storage.meterId) return false;
    return Object.values(meters).every(expected => {
        const price = parsed.data.find(candidate => candidate.meter_id === expected.meterId);
        const rate = decimalRate(expected.unitAmountDecimal);
        return price && rate !== undefined && decimalRate(price.price_per_unit) === rate
            && (price.currency === 'USD' || (!subscription && price.currency === undefined)) && (price.free_threshold ?? 0) === 0
            && price.credit_entitlement_id == null && price.meter_units_per_credit == null;
    });
}

export function dodoMeteredUsage(history: z.infer<typeof DodoUsageHistory>, target: MeteredRenewalTarget) {
    const quantities: MeteredUsageQuantities = { transcription: 0, storage: 0 };
    const amounts: number[] = [];
    if (!history.items.length) return { quantities, amounts };
    const [period] = history.items;
    if (history.items.length !== 1 || Date.parse(period.start_date) !== Date.parse(target.usageStartsAt)
        || Date.parse(period.end_date) !== Date.parse(target.usageEndsAt)) return;
    const kinds = Object.keys(NATIVE_USAGE_EVENT_NAMES) as (keyof UsageMeters)[];
    const seen = new Set<string>();
    for (const row of period.meters) {
        const kind = kinds.find(name => target.usageMeters[name].meterId === row.id);
        if (!kind) return;
        const price = decimalRate(target.usageMeters[kind].unitAmountDecimal);
        const quantity = Number(row.chargeable_units);
        if (!price || seen.has(row.id) || row.currency !== 'USD' || row.free_threshold !== 0
            || decimalRate(row.price_per_unit) !== price || !Number.isSafeInteger(quantity)
            || quantity !== Number(row.consumed_units)) return;
        const amountAtoms = BigInt(quantity) * BigInt(parseUnitPriceAtoms(price));
        // Dodo publishes an integer total. Only its rounding of this exact unit
        // rate to a whole cent can differ from the local decimal amount.
        if (BigInt(row.total_price) < amountAtoms / ATOMS_PER_CENT
            || BigInt(row.total_price) > ceilAtoms(amountAtoms, ATOMS_PER_CENT)) return;
        seen.add(row.id);
        quantities[kind] = quantity;
        amounts.push(row.total_price);
    }
    return { quantities, amounts };
}

import { MANAGED_TRANSCRIPTION_PROVIDERS, MANAGED_USAGE_POLICY_VERSION, type UsagePricingTier } from '@/lib/billing/catalog';

export { assertManagedTranscriptionLimits, managedProvider, MICROS_PER_CENT, storageMilliGiB, usagePricingTier, weightedBlocks,
    type ManagedProvider, type UsagePricingTier } from '@/lib/billing/catalog';

/** Historical Stripe catalog shape. Preserve its fields and order for archived snapshots. */
export const BILLING_CATALOG = {
    version: MANAGED_USAGE_POLICY_VERSION, currency: 'usd',
    providers: MANAGED_TRANSCRIPTION_PROVIDERS,
    meters: {
        storage: { eventName: 'storage_peak_milligib_v2' },
        transcription: { eventName: 'transcription_weighted_blocks_v2' },
    },
    lifetime: {
        meters: {
            storage: { eventName: 'storage_peak_milligib_lifetime_v2' },
            transcription: { eventName: 'transcription_weighted_blocks_lifetime_v2' },
        },
    },
} as const;
export function getUsageMeterDefinitions(tier: UsagePricingTier) {
    return tier === 'lifetime' ? BILLING_CATALOG.lifetime.meters : BILLING_CATALOG.meters;
}
/** First-setup examples only. Imported Stripe prices are the live financial authority. */
export const INITIAL_RETAIL_SEED = { recurring: { storage: '0.02', transcription: '0.25' }, lifetime: { storage: '0.02', transcription: '0.25' } } as const;

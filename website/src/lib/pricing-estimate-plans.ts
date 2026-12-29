// Server only. Keep the launch catalog out of the calculator's browser bundle.
import { MANAGED_LAUNCH_OFFERS, MANAGED_LAUNCH_WEIGHTS, MANAGED_STORAGE_PACKS } from '../../../shared/managed-launch-pricing';
import type { WebsitePricingSnapshot } from '../../../shared/website-pricing';
import type { EstimatePlan } from './pricing-estimate';

export const plannedProviders = [
    { id: 'soniox', name: 'Soniox', weight: MANAGED_LAUNCH_WEIGHTS.soniox },
    { id: 'elevenlabs', name: 'ElevenLabs', weight: MANAGED_LAUNCH_WEIGHTS.elevenlabs },
    { id: 'gemini', name: 'Gemini', weight: MANAGED_LAUNCH_WEIGHTS.gemini },
];

export function launchEstimates(): EstimatePlan[] {
    return MANAGED_LAUNCH_OFFERS.map(plan => ({
        key: plan.key, name: plan.name, price: plan.price, interval: plan.interval,
        storageBytes: plan.storageBytes, weightedMinutes: plan.weightedMinutes,
        storageRate: plan.tariff.storageGiB,
        storagePacks: plan.interval === 'monthly' ? MANAGED_STORAGE_PACKS : [],
        providers: plannedProviders.map(provider => ({ ...provider, weightedRate: plan.tariff.weightedMinute })),
        minimumRecording: 0,
    }));
}

export function publishedEstimates(plans: WebsitePricingSnapshot['pricing']['plans']): EstimatePlan[] {
    return plans.flatMap(({ key, name, price, currency, interval, storageBytes, weightedMinutes, usage, storagePacks, available }) => {
        if (!available || currency !== 'USD' || !usage || storageBytes === null || weightedMinutes === null) return [];
        const baseRate = usage.transcriptionUsdPerWeightedMinute;
        return [{
            key, name, price, interval, storageBytes, weightedMinutes, storagePacks: storagePacks ?? [],
            storageRate: Number(usage.storageUsdPerGiB),
            minimumRecording: Number(usage.minimumRecordingUsd),
            providers: usage.providers.map(({ id, name, multiplier, usdPerMinute }) => ({
                id, name, weight: multiplier,
                weightedRate: baseRate === undefined ? Number(usdPerMinute) / multiplier : Number(baseRate),
            })),
        }];
    });
}

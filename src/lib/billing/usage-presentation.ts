import 'server-only';
import { transcriptionPricing } from '@/lib/config';
import { MANAGED_TRANSCRIPTION_PROVIDERS, weightedBlocks, type UsagePricingTier } from './catalog';
import { formatUsdAtoms, quoteUsageQuantity, validateUsageTariff, type UsageTariffPair } from './usage-tariff';

export interface UsagePricePresentation {
    tier: UsagePricingTier;
    ready: boolean;
    currency: 'usd';
    minimumRecordingUsd: string;
    catalogVersion?: string;
    transcription?: { quantityUnit: 'weighted_15s_block'; unitAmountDecimal: string; usdPerUnit: string };
    transcriptionUsdPerWeightedMinute?: string;
    storage?: { quantityUnit: 'milliGiB'; unitAmountDecimal: string; usdPerUnit: string };
    storageUsdPerGiB?: string;
    providers: { id: string; name: string; multiplier: number; usdPerMinute: string }[];
}

/** Display only the reviewed customer tariff; costs and credentials never enter public responses. */
export function usagePricePresentation(tier: UsagePricingTier, tariffs?: UsageTariffPair): UsagePricePresentation {
    const result: UsagePricePresentation = { tier, ready: false, currency: 'usd',
        minimumRecordingUsd: '0', providers: [] };
    if (!tariffs) return result;
    const weights = transcriptionPricing(true);
    try {
        const audio = validateUsageTariff(tariffs.transcription), storage = validateUsageTariff(tariffs.storage);
        if (audio.kind !== 'transcription' || storage.kind !== 'storage' || audio.usageTier !== tier || storage.usageTier !== tier
            || audio.catalogVersion !== storage.catalogVersion) return result;
        result.providers = Object.keys(MANAGED_TRANSCRIPTION_PROVIDERS).map(id => ({ id,
            name: id === 'soniox' ? 'Soniox' : id === 'gemini' ? 'Gemini' : 'ElevenLabs', multiplier: weights[id],
            usdPerMinute: formatUsdAtoms(quoteUsageQuantity(audio, weightedBlocks(60, weights[id])).exactAtoms) }));
        result.transcriptionUsdPerWeightedMinute = formatUsdAtoms(quoteUsageQuantity(audio, weightedBlocks(60, 1)).exactAtoms);
        result.storageUsdPerGiB = formatUsdAtoms(quoteUsageQuantity(storage, 1000).exactAtoms);
        result.minimumRecordingUsd = formatUsdAtoms(quoteUsageQuantity(audio, audio.minimumQuantity).exactAtoms);
        result.transcription = { quantityUnit: 'weighted_15s_block', unitAmountDecimal: audio.unitAmountDecimal, usdPerUnit: formatUsdAtoms(audio.unitPriceAtoms) };
        result.storage = { quantityUnit: 'milliGiB', unitAmountDecimal: storage.unitAmountDecimal, usdPerUnit: formatUsdAtoms(storage.unitPriceAtoms) };
        result.catalogVersion = audio.catalogVersion; result.ready = true;
    } catch { result.providers = []; }
    return result;
}

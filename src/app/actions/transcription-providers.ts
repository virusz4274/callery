'use server';

import { billingEnabled, transcriptionPricing, transcriptionProvider } from '@/lib/config';
import { effectiveTranscriptionProvider, resolveEffectiveTranscriptionPolicy } from '@/lib/transcription-multipliers';

import { TranscriptionFactory, TranscriptionProviderId } from '@/services/transcription/factory';
import { getSystemSettings } from '@/lib/db/users';

export interface AvailableProvider {
    id: TranscriptionProviderId;
    name: string;
    description: string;
    multiplier: number;
    isInstanceDefault?: boolean;
}

/**
 * Get available transcription providers (only those with API keys configured)
 */
export async function getAvailableProviders(): Promise<AvailableProvider[]> {
    const settings = await getSystemSettings();
    const managed = billingEnabled();
    const policy = resolveEffectiveTranscriptionPolicy(managed, transcriptionPricing(managed), settings?.transcriptionMultipliers);

    const team = settings?.team;
    const instanceDefault = transcriptionProvider();
    return TranscriptionFactory.getAvailableProviders(policy).filter(config => !team?.enabled || (team.transcriptionMode !== 'off' && config.id === team.transcriptionProvider)).map((config) => ({
        id: config.id,
        name: config.name,
        description: config.description,
        multiplier: config.defaultMultiplier,
        isInstanceDefault: config.id === instanceDefault,
    }));
}

/**
 * Get multiplier for a specific provider
 */
export async function getProviderMultiplier(provider: TranscriptionProviderId): Promise<number> {
    const settings = await getSystemSettings();
    const managed = billingEnabled();
    const policy = resolveEffectiveTranscriptionPolicy(managed, transcriptionPricing(managed), settings?.transcriptionMultipliers);
    return effectiveTranscriptionProvider(policy, provider).multiplier;
}

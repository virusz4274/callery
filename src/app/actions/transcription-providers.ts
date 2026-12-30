'use server';

import { billingEnabled, transcriptionPricing } from '@/lib/config';
import { effectiveTranscriptionProvider, resolveEffectiveTranscriptionPolicy } from '@/lib/transcription-multipliers';

import type { TranscriptionProviderId } from '@/services/transcription/factory';
import { getSystemSettings } from '@/lib/db/users';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { availableProvidersFor } from '@/lib/transcription/available-providers';
export type { AvailableProvider } from '@/lib/transcription/available-providers';

export async function getAvailableProviders() {
    return availableProvidersFor(await getAuthSubjectFromSession());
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

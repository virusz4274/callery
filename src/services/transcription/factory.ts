import { billingEnabled, compatTranscriptionConfig, geminiApiKey, transcriptionPricing, transcriptionProvider, type TranscriptionProvider } from '@/lib/config';
import { effectiveTranscriptionProvider, resolveEffectiveTranscriptionPolicy, type EffectiveTranscriptionPolicy } from '@/lib/transcription-multipliers';
import { getTranscriptionService } from './index';
import { providerRecordingLimits, type ProviderRecordingLimits } from '@/lib/transcription/long-recordings';
import type { ITranscriptionService } from './types';
export type TranscriptionProviderId = TranscriptionProvider;
export interface ProviderConfig extends ProviderRecordingLimits {
    id: TranscriptionProviderId;
    name: string;
    description: string;
    defaultMultiplier: number;
    envKey: string;
}
const PROVIDER_CONFIGS: Record<TranscriptionProviderId, Omit<ProviderConfig, 'defaultMultiplier'>> = {
    soniox: { id: 'soniox', name: 'Soniox', description: 'Cloud transcription with speaker detection', envKey: 'SONIOX_API_KEY' },
    elevenlabs: { id: 'elevenlabs', name: 'ElevenLabs', description: 'Cloud transcription with speaker detection', envKey: 'ELEVENLABS_API_KEY' },
    gemini: { id: 'gemini', name: 'Gemini', description: 'Audio transcription through Gemini', envKey: 'GOOGLE_GENERATIVE_AI_API_KEY' },
    openai_compat: { id: 'openai_compat', name: 'Compatible server', description: 'Use your own Whisper API server', envKey: 'TRANSCRIPTION_COMPAT_BASE_URL' },
};
export class TranscriptionFactory {
    static getService(provider: TranscriptionProviderId): ITranscriptionService {
        return getTranscriptionService({ transcriptionSettings: { defaultProvider: provider } }).service;
    }
    static isProviderAvailable(provider: TranscriptionProviderId): boolean {
        if (provider === 'openai_compat') return !!compatTranscriptionConfig();
        if (provider === 'gemini') return !!geminiApiKey()?.trim();
        const config = PROVIDER_CONFIGS[provider];
        return !!config && !!process.env[config.envKey]?.trim();
    }
    static getAvailableProviders(policy?: EffectiveTranscriptionPolicy, geminiOverride?: string): ProviderConfig[] {
        policy ??= resolveEffectiveTranscriptionPolicy(billingEnabled(), transcriptionPricing());
        const defaultProvider = transcriptionProvider();
        return Object.values(PROVIDER_CONFIGS)
            .filter(config => policy.multipliers[config.id] !== undefined && this.isProviderAvailable(config.id))
            .sort((a, b) => Number(b.id === defaultProvider) - Number(a.id === defaultProvider))
            .map(config => ({
                ...config,
                ...providerRecordingLimits(config.id, policy.mode === 'managed', geminiOverride),
                defaultMultiplier: effectiveTranscriptionProvider(policy, config.id).multiplier,
            }));
    }
}

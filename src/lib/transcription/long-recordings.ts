import { MANAGED_TRANSCRIPTION_PROVIDERS as catalog } from '@/lib/billing/catalog';
import { geminiModel, serverEnv, type TranscriptionProvider } from '@/lib/config';
import type { User } from '@/lib/db/types';
import { isKnownAudioDuration } from '@/lib/utils/billing';

export interface ProviderRecordingLimits {
    maximumAudioSeconds?: number;
    canReceiveLongRecordings?: boolean;
}

function hasLongRecordingCallback(provider: 'soniox' | 'elevenlabs') {
    const secret = provider === 'soniox' ? serverEnv.SONIOX_WEBHOOK_SECRET : serverEnv.ELEVENLABS_WEBHOOK_SECRET;
    return Boolean(secret?.trim());
}

/** Only native Gemini transcription with speaker labels and word timestamps has this cap. */
export function providerRecordingLimits(provider: TranscriptionProvider, managed: boolean, geminiOverride?: string): ProviderRecordingLimits {
    if (provider === 'gemini') {
        const native = managed || (geminiOverride?.trim() || geminiModel('transcription')).replace(/^models\//, '') === catalog.gemini.model;
        return native ? { maximumAudioSeconds: catalog.gemini.maximumAudioSeconds, canReceiveLongRecordings: false } : {};
    }
    if (provider === 'openai_compat') return {};
    // Ordinary self-hosted requests can still use synchronous transcription.
    // Automatic handoff of long recordings always requires an async callback.
    return {
        ...(managed && { maximumAudioSeconds: catalog[provider].maximumAudioSeconds }),
        canReceiveLongRecordings: hasLongRecordingCallback(provider),
    };
}

/** Personal upload jobs only. An undefined result means store without transcribing. */
export function automaticTranscriptionProvider(
    primary: TranscriptionProvider,
    preferences: User['transcriptionSettings'],
    duration: number,
    managed: boolean,
): TranscriptionProvider | undefined {
    if (!preferences.autoTranscribe) return;
    if (primary !== 'gemini') return primary;
    const limit = providerRecordingLimits(primary, managed, preferences.defaultModel).maximumAudioSeconds;
    if (!limit) return primary;
    if (!isKnownAudioDuration(duration)) return;
    if (duration <= limit) return primary;
    const selected = preferences.longRecordingProvider;
    if ((selected === 'elevenlabs' || selected === 'soniox') && duration <= catalog[selected].maximumAudioSeconds) return selected;
}

export function assertLongRecordingTarget(provider: TranscriptionProvider, duration: number) {
    if ((provider !== 'soniox' && provider !== 'elevenlabs') || !hasLongRecordingCallback(provider)) {
        throw new Error('The selected long-recording provider needs a configured callback. Choose another provider or contact your administrator.');
    }
    if (!isKnownAudioDuration(duration) || duration > catalog[provider].maximumAudioSeconds) {
        throw new Error(`This provider supports recordings up to ${catalog[provider].maximumAudioSeconds / 60} minutes. Choose another provider or split this recording.`);
    }
}

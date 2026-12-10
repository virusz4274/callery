import { MANAGED_LAUNCH_WEIGHTS } from '../../../shared/managed-launch-pricing';

/** Managed provider and model allowlist, including the default weights. */
export const MANAGED_USAGE_POLICY_VERSION = '2026-12-10-v6';
export const MANAGED_TRANSCRIPTION_PROVIDERS = {
    soniox: { multiplier: MANAGED_LAUNCH_WEIGHTS.soniox, model: 'stt-async-v6', maximumAudioSeconds: 18_000, maximumFileBytes: 2_147_483_648 },
    gemini: { multiplier: MANAGED_LAUNCH_WEIGHTS.gemini, model: 'gemini-3.5-transcribe', maximumAudioSeconds: 1800, maximumFileBytes: 2_147_483_648 },
    elevenlabs: { multiplier: MANAGED_LAUNCH_WEIGHTS.elevenlabs, model: 'scribe_v3', maximumAudioSeconds: 36_000, maximumFileBytes: 2_147_483_648 },
} as const;

export type ManagedProvider = keyof typeof MANAGED_TRANSCRIPTION_PROVIDERS;
export type UsagePricingTier = 'recurring' | 'lifetime';
/** Only the verified entitlement selects the Lifetime tariff. A selected plan is not purchase evidence. */
export function usagePricingTier(user: { billingEntitlement?: { source?: string } }): UsagePricingTier {
    return user.billingEntitlement?.source === 'lifetime' ? 'lifetime' : 'recurring';
}
export const MICROS_PER_CENT = 10_000;
export function managedProvider(provider: string, model?: string) {
    if (!Object.hasOwn(MANAGED_TRANSCRIPTION_PROVIDERS, provider)) throw new Error('This transcription provider is not available in the managed catalog.');
    const entry = MANAGED_TRANSCRIPTION_PROVIDERS[provider as ManagedProvider];
    const normalized = model?.replace(/^models\//, '');
    if (normalized && normalized !== entry.model) {
        throw new Error('This model is not in the priced managed catalog.');
    }
    return entry;
}
export function weightedBlocks(durationSeconds: number, multiplier: number): number {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isSafeInteger(multiplier) || multiplier <= 0) throw new Error('Invalid managed transcription quantity.');
    const value = Math.ceil(durationSeconds / 15) * multiplier;
    if (!Number.isSafeInteger(value * 15)) throw new Error('Transcription quantity exceeds the supported limit.');
    return value;
}
export function storageMilliGiB(bytes: number): number {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid storage quantity.');
    return Number((BigInt(bytes) * BigInt(1000) + BigInt(1073741823)) / BigInt(1073741824));
}

export function assertManagedTranscriptionLimits(provider: string, model: string | undefined, durationSeconds: number, fileSize: number) {
    const tariff = managedProvider(provider, model);
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || !Number.isSafeInteger(fileSize) || fileSize <= 0) throw new Error('Managed transcription requires verified duration and byte size.');
    if (durationSeconds > tariff.maximumAudioSeconds) throw new Error(`This provider supports recordings up to ${tariff.maximumAudioSeconds / 60} minutes. Choose another provider or split this recording.`);
    if (fileSize > tariff.maximumFileBytes) throw new Error('This provider supports files up to 2 GiB.');
    return tariff;
}

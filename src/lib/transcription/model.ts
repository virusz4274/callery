import { billingEnabled, compatTranscriptionConfig, geminiModel, serverEnv, type TranscriptionProvider } from '@/lib/config';
import { managedProvider } from '@/lib/billing/catalog';

/** Resolve once when approving work; the worker must honor the reviewed model. */
export function defaultTranscriptionModel(provider: TranscriptionProvider): string | undefined {
    if (billingEnabled()) return managedProvider(provider).model;
    switch (provider) {
        case 'gemini': return geminiModel('transcription');
        case 'openai_compat': return compatTranscriptionConfig()?.model;
        case 'soniox': return serverEnv.SONIOX_MODEL_ID;
        case 'elevenlabs': return serverEnv.ELEVENLABS_MODEL_ID;
    }
}

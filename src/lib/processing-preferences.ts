import type { AvailableProvider } from '@/app/actions/transcription-providers';
import type { TranscriptionProvider } from './config';

type Preferences = { autoTranscribe: boolean; defaultProvider?: TranscriptionProvider };

export function providerUsageLabel({ name, multiplier }: Pick<AvailableProvider, 'name' | 'multiplier'>) {
    return Number.isFinite(multiplier) && multiplier > 0 ? `${name} · ${multiplier}× weight` : name;
}

export function processingChanges(saved: Preferences, draft: Preferences): Partial<Preferences> {
    return {
        ...(saved.autoTranscribe !== draft.autoTranscribe && { autoTranscribe: draft.autoTranscribe }),
        ...(saved.defaultProvider !== draft.defaultProvider && { defaultProvider: draft.defaultProvider }),
    };
}

/** An unset preference inherits the instance setting even when it isn't available. */
export function selectedProcessingProvider(providers: AvailableProvider[], preferred?: TranscriptionProvider) {
    return providers.find(provider => preferred ? provider.id === preferred : provider.isInstanceDefault)?.id;
}

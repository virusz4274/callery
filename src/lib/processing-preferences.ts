import type { AvailableProvider } from '@/app/actions/transcription-providers';
import type { TranscriptionProvider } from './config';
import type { User } from './types';

export type ProcessingPreferences = Pick<User['transcriptionSettings'], 'autoTranscribe' | 'defaultProvider' | 'longRecordingProvider'>;

export function providerUsageLabel({ name, multiplier }: Pick<AvailableProvider, 'name' | 'multiplier'>) {
    return Number.isFinite(multiplier) && multiplier > 0 ? `${name} · ${multiplier}× weight` : name;
}

export function processingChanges(saved: ProcessingPreferences, draft: ProcessingPreferences): Partial<ProcessingPreferences> {
    const longRecordingProvider = draft.longRecordingProvider ?? 'none';
    return {
        ...(saved.autoTranscribe !== draft.autoTranscribe && { autoTranscribe: draft.autoTranscribe }),
        ...(saved.defaultProvider !== draft.defaultProvider && { defaultProvider: draft.defaultProvider }),
        ...((saved.longRecordingProvider ?? 'none') !== longRecordingProvider && { longRecordingProvider }),
    };
}

/** An unset preference inherits the instance setting even when it isn't available. */
export function selectedProcessingProvider(providers: AvailableProvider[], preferred?: TranscriptionProvider) {
    return providers.find(provider => preferred ? provider.id === preferred : provider.isInstanceDefault)?.id;
}

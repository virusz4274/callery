import { isTranscriptionFileSizeAllowed } from '@/lib/transcription-limits';
import { MANAGED_TRANSCRIPTION_PROVIDERS } from '@/lib/billing/catalog';
import { calculateBilledDuration, isKnownAudioDuration } from '@/lib/utils/billing';
import type { BatchProvider, BatchResponse, WaitingRecording } from './batch-types';

type Audio = Pick<WaitingRecording, 'duration' | 'fileSize'>;

// A self-hosted draft keeps the model approved when it was saved, even if defaults changed.
export function draftProvider(provider: BatchProvider, draft?: Pick<BatchResponse, 'provider' | 'model' | 'requiredPolicy'>): BatchProvider {
    if (provider.id !== 'gemini' || draft?.provider !== 'gemini' || !draft.model || draft.requiredPolicy) return provider;
    const native = MANAGED_TRANSCRIPTION_PROVIDERS.gemini;
    return { ...provider, maximumAudioSeconds: draft.model.replace(/^models\//, '') === native.model ? native.maximumAudioSeconds : undefined };
}

function canTakeLongRecording(provider: Pick<BatchProvider, 'id' | 'canReceiveLongRecordings' | 'maximumAudioSeconds'>, duration: number) {
    if (!provider.canReceiveLongRecordings || (provider.id !== 'soniox' && provider.id !== 'elevenlabs')) return false;
    return isKnownAudioDuration(duration) && duration <= (provider.maximumAudioSeconds ?? MANAGED_TRANSCRIPTION_PROVIDERS[provider.id].maximumAudioSeconds);
}

export function exceedsDuration(recording: Audio, provider: Pick<BatchProvider, 'maximumAudioSeconds'> | undefined) {
    return provider?.maximumAudioSeconds !== undefined && recording.duration > provider.maximumAudioSeconds;
}

export function fileProblem(recording: Audio, provider?: BatchProvider) {
    if (recording.fileSize !== undefined && !isTranscriptionFileSizeAllowed(recording.fileSize)) return 'Over the 2 GiB transcription limit.';
    if (provider?.maximumAudioSeconds !== undefined && !isKnownAudioDuration(recording.duration)) return 'Duration unavailable. Upload a supported audio file again.';
    if (provider?.maximumAudioSeconds !== undefined && (provider.id === 'soniox' || provider.id === 'elevenlabs')
        && recording.duration > MANAGED_TRANSCRIPTION_PROVIDERS.gemini.maximumAudioSeconds && !provider.canReceiveLongRecordings) {
        return 'Provider unavailable for long recordings.';
    }
}

export function recordingCount(count: number) {
    return `${count} recording${count === 1 ? '' : 's'}`;
}

function group(provider: BatchProvider, recordings: WaitingRecording[]) {
    const weightedSeconds = recordings.reduce((total, item) => total + Math.ceil(calculateBilledDuration(item.duration) * provider.multiplier), 0);
    return { provider, recordingIds: recordings.map(item => item.id), weightedSeconds };
}

/** A proposed split is complete only after the user chooses a provider for every file. */
export function planBatchSelection(recordings: WaitingRecording[], providers: BatchProvider[], primaryId: string, alternateId: string) {
    const primary = providers.find(provider => provider.id === primaryId);
    const blocked: WaitingRecording[] = [], longer: WaitingRecording[] = [], regular: WaitingRecording[] = [];
    for (const recording of recordings) {
        if (fileProblem(recording, primary)) blocked.push(recording);
        else if (exceedsDuration(recording, primary)) longer.push(recording);
        else regular.push(recording);
    }
    const alternatives = longer.length ? providers.filter(provider => provider.id !== primaryId
        && longer.every(item => canTakeLongRecording(provider, item.duration))) : [];
    const alternate = alternatives.find(provider => provider.id === alternateId);
    const ready = primary && !blocked.length && (!longer.length || alternate);
    const groups = ready ? [
        ...(regular.length ? [group(primary, regular)] : []),
        ...(alternate ? [group(alternate, longer)] : []),
    ] : [];
    return { primary, blocked, longer, alternatives, alternate, groups };
}

import type { RecordingResponse } from './db/types';

export function recordingNeedsRefresh(recording: Pick<RecordingResponse, 'transcriptionStatus' | 'processingProgress' | 'processingStatus'> | undefined): boolean {
    if (!recording) return false;
    if (recording.processingStatus?.code === 'enrichment_queued') return true;
    const state = recording.processingStatus?.state;
    if (state && ['failed', 'blocked', 'needs_review'].includes(state)) return false;
    return recording.transcriptionStatus === 'processing' || state === 'running' ||
        Boolean(recording.processingProgress?.transcriptAvailable && ['pending', 'running'].includes(recording.processingProgress.enrichmentState));
}

export function recordingContentChanged(
    previous: RecordingResponse | undefined,
    next: Pick<RecordingResponse, 'transcriptionStatus' | 'processingProgress' | 'processingStatus' | 'transcriptRevision' | 'transcriptEditVersion'>,
): boolean {
    return Boolean(previous && (
        next.processingProgress?.transcriptAvailable && !previous.fullTranscript ||
        next.transcriptRevision && next.transcriptRevision !== previous.transcriptRevision ||
        (next.transcriptEditVersion ?? 0) !== (previous.transcriptEditVersion ?? 0) ||
        next.transcriptionStatus !== previous.transcriptionStatus && !recordingNeedsRefresh(next)
    ));
}

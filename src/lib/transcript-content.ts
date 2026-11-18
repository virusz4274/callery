import type { Recording, TranscriptionSegment } from './db/types';

/** Keep accepted word ordering stable for existing revision/checkpoint hashes. */
export function withoutCorrectionSources(segments: TranscriptionSegment[]): TranscriptionSegment[] {
    return segments.map(({ source, ...segment }) => { void source; return segment; });
}

/** Explicit reader projection: correction sources and editor identities stay private. */
export function readerTranscript(segments: TranscriptionSegment[] | undefined): TranscriptionSegment[] | undefined {
    return segments?.map(segment => ({ speakerId: segment.speakerId, text: segment.text, start: segment.start, end: segment.end,
        words: segment.words?.map(word => ({ text: word.text, start: word.start, end: word.end, speakerId: word.speakerId, confidence: word.confidence })) ?? [],
        ...(segment.transliteratedText === undefined ? {} : { transliteratedText: segment.transliteratedText }) }));
}

export function speakerLabel(speakerId: string, speakers: string[], names?: Record<string, string>): string {
    const alias = names && Object.hasOwn(names, speakerId) ? names[speakerId] : undefined;
    return (typeof alias === 'string' && alias) || (speakerId ? `Speaker ${speakers.indexOf(speakerId) + 1}` : 'Unknown speaker');
}

export function currentSummary(recording: Pick<Recording, 'summary' | 'derivedContentStale'>): string | undefined {
    return recording.derivedContentStale?.summary ? undefined : recording.summary;
}

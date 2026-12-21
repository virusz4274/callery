import type { TranscriptionSegment, TranscriptionWord } from '@/lib/db/types';
import type { SonioxTranscript } from './soniox-api-types';

/** Soniox text pieces include whitespace and can start or end inside a word. */
export function parseSonioxTranscript(value: unknown, transcriptionId: string) {
    const transcript = value as SonioxTranscript | null;
    if (!transcript || transcript.id !== transcriptionId || typeof transcript.text !== 'string'
        || (transcript.tokens !== undefined && !Array.isArray(transcript.tokens))) {
        throw new Error('Soniox returned an invalid transcript.');
    }
    const segments: TranscriptionSegment[] = [];
    const languageWeights = new Map<string, number>();
    let segment: TranscriptionSegment | undefined;

    for (const token of transcript.tokens ?? []) {
        if (!token || typeof token.text !== 'string') throw new Error('Soniox returned an invalid transcript token.');
        const speaker = typeof token.speaker === 'string' ? token.speaker : undefined;
        const speakerId = speaker ? `Speaker ${speaker}` : 'Unknown';
        if (!segment || segment.speakerId !== speakerId) {
            segment = { speakerId, text: '', words: [] };
            segments.push(segment);
        }

        const word: TranscriptionWord = { text: token.text };
        if (speaker) word.speakerId = speaker;
        if (typeof token.confidence === 'number') word.confidence = token.confidence;
        if (typeof token.start_ms === 'number') {
            word.start = token.start_ms / 1000;
            segment.start ??= word.start;
        }
        if (typeof token.end_ms === 'number') {
            word.end = token.end_ms / 1000;
            segment.end = word.end;
        }
        segment.words.push(word);
        segment.text += token.text;

        const language = token.language;
        const characters = token.text.trim().length;
        if (typeof language === 'string' && language && characters) {
            languageWeights.set(language, (languageWeights.get(language) ?? 0) + characters);
        }
    }

    const languageCode = [...languageWeights].sort((left, right) => right[1] - left[1])[0]?.[0] ?? 'unknown';
    return { text: transcript.text, segments, languageCode };
}

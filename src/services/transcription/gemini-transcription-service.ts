import { ITranscriptionService, TranscriptionResult, TranscribeOptions } from './types';
import { getGeminiClient, hasGeminiKey } from '@/services/ai/client';
import { TranscriptionSegment, TranscriptionWord } from '@/lib/db/types';
import { logger } from '@/lib/logger';
import { geminiApiKey, geminiModel } from '@/lib/config';
import { emptyTranscriptError, ProcessingError } from '@/lib/transcription/processing-errors';
import { AudioTranscriptionConfigMode, type Transcription } from '@google/genai';
import { uploadGeminiAudio } from './gemini-media';
import { submissionThrottle } from '@/lib/transcription/provider-cooldowns';
import { MANAGED_TRANSCRIPTION_PROVIDERS } from '@/lib/billing/catalog';

/**
 * Expected shape of the model's JSON answer. Everything is optional at the
 * type level because model output is untrusted — parseGeminiTranscript
 * validates and falls back instead of throwing.
 */
export interface GeminiTranscriptJson {
    language?: unknown;
    segments?: unknown;
}

function asFinite(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function formatSpeakerId(speaker: unknown): string {
    if (typeof speaker !== 'string' || !speaker) return 'Unknown';
    const match = speaker.match(/^speaker_(\d+)$/i);
    if (match) return `Speaker ${match[1]}`;
    return speaker;
}

/**
 * Validate untrusted model JSON into segments. Returns zero or more valid
 * segments plus the detected language; callers fall back to a single
 * untimed segment when nothing valid comes back. Exported for unit testing.
 */
export function parseGeminiTranscript(
    json: unknown,
    durationSeconds?: number,
): { languageCode: string; segments: TranscriptionSegment[] } {
    const languageCode =
        typeof json === 'object' && json !== null && typeof (json as GeminiTranscriptJson).language === 'string'
            ? ((json as GeminiTranscriptJson).language as string) || 'unknown'
            : 'unknown';

    const clamp = (value: number): number =>
        durationSeconds !== undefined ? Math.min(Math.max(value, 0), durationSeconds) : Math.max(value, 0);

    const segments: TranscriptionSegment[] = [];
    const rawSegments =
        typeof json === 'object' && json !== null && Array.isArray((json as GeminiTranscriptJson).segments)
            ? ((json as GeminiTranscriptJson).segments as unknown[])
            : [];

    for (const raw of rawSegments) {
        if (typeof raw !== 'object' || raw === null) continue;
        const record = raw as Record<string, unknown>;
        if (typeof record.text !== 'string' || !record.text.trim()) continue;

        const start = clamp(asFinite(record.start, 0));
        const end = clamp(asFinite(record.end, start));

        const words: TranscriptionWord[] = [];
        if (Array.isArray(record.words)) {
            for (const rawWord of record.words) {
                if (typeof rawWord !== 'object' || rawWord === null) continue;
                const wordRecord = rawWord as Record<string, unknown>;
                if (typeof wordRecord.text !== 'string' || !wordRecord.text) continue;
                const wordStart = clamp(asFinite(wordRecord.start, start));
                words.push({
                    text: wordRecord.text,
                    start: wordStart,
                    end: clamp(asFinite(wordRecord.end, wordStart)),
                });
            }
        }

        const speakerId = formatSpeakerId(record.speaker);
        for (const word of words) {
            word.speakerId = speakerId;
        }

        segments.push({ speakerId, text: record.text.trim(), start, end, words });
    }

    return { languageCode, segments };
}

const TRANSCRIPTION_PROMPT = `Transcribe this audio precisely. Identify distinct speakers as SPEAKER_0, SPEAKER_1, etc.
Return ONLY valid JSON, no markdown fences, with this exact shape:
{"language": "<bcp47 or 'unknown'>", "segments": [{"speaker": "SPEAKER_0", "text": "...", "start": 0.0, "end": 1.2, "words": [{"text": "...", "start": 0.0, "end": 0.4}]}]}
Rules: start/end are seconds (float) into the audio. Every segment needs words with timestamps. Start a new segment when the speaker changes.`;

/** Native ASR returns speaker turns and protobuf duration strings instead of prompted JSON. */
export function parseNativeGeminiTranscript(transcriptions: Transcription[], durationSeconds?: number) {
    const seconds = (offset: string | undefined): number | undefined =>
        offset && /^\d+(?:\.\d+)?s$/.test(offset) ? Number(offset.slice(0, -1)) : undefined;
    return parseGeminiTranscript({
        language: transcriptions.find(part => part.languageCode)?.languageCode,
        segments: transcriptions.map(part => {
            const words = (part.words ?? []).map(word => ({
                text: word.word,
                start: seconds(word.startOffset),
                end: seconds(word.endOffset),
            }));
            return {
                speaker: part.speakerLabel,
                text: part.text || words.map(word => word.text).filter(Boolean).join(' '),
                start: words[0]?.start,
                end: words.at(-1)?.end ?? durationSeconds,
                words,
            };
        }),
    }, durationSeconds);
}

export class GeminiTranscriptionService implements ITranscriptionService {
    constructor() {
        if (!hasGeminiKey()) {
            logger.warn('GOOGLE_GENERATIVE_AI_API_KEY is not defined. Gemini transcription will fail.');
        }
    }

    async transcribe(fileUrl: string, options?: TranscribeOptions): Promise<TranscriptionResult> {
        const model = options?.model?.trim() || geminiModel('transcription');
        const durationSeconds = options?.durationSeconds;
        const native = MANAGED_TRANSCRIPTION_PROVIDERS.gemini;
        const nativeTranscription = model.replace(/^models\//, '') === native.model;
        if (nativeTranscription && durationSeconds !== undefined && durationSeconds > native.maximumAudioSeconds) {
            throw new Error(`${native.model} supports at most ${native.maximumAudioSeconds / 60} minutes with speaker labels and word timestamps. Choose another provider or split this recording. Self-hosted installations can also set GEMINI_MODEL_TRANSCRIPTION to gemini-3.8-flash.`);
        }
        const ai = getGeminiClient();
        const apiKey = geminiApiKey();
        if (!apiKey) throw new Error('Gemini transcription is not configured.');
        const uploaded = await uploadGeminiAudio(fileUrl, apiKey);
        const fileName = uploaded.name;
        if (!fileName) {
            throw new Error('Gemini file upload did not return a file reference');
        }

        try {
            try {
                let state = uploaded.state;
                const deadline = Date.now() + 60_000;
                while (state === 'PROCESSING' && Date.now() < deadline) {
                    await new Promise((resolve) => setTimeout(resolve, 2000));
                    const current = await ai.files.get({ name: fileName, config: { abortSignal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) } });
                    state = current.state;
                    uploaded.uri ??= current.uri;
                }
                if (!uploaded.uri || state !== 'ACTIVE') throw new Error('Incomplete Gemini file preparation.');
            } catch {
                throw new ProcessingError('Gemini could not prepare the recording for transcription.',
                    { stage: 'transcription', state: 'blocked', code: 'provider_upload_unavailable', retryAction: 'retry_transcription', providerOutcome: 'not_started' });
            }

            const response = await ai.models.generateContent({
                model,
                contents: [
                    { fileData: { fileUri: uploaded.uri, mimeType: uploaded.mimeType || 'audio/mpeg' } },
                    ...(nativeTranscription ? [] : [{ text: TRANSCRIPTION_PROMPT }]),
                ],
                config: nativeTranscription
                    ? { abortSignal: AbortSignal.timeout(120_000), automaticContinuation: false, maxOutputTokens: Math.min(65_536, options?.processingEnvelope?.maxAsrOutputTokens || 8192), audioTranscriptionConfig: { mode: AudioTranscriptionConfigMode.VERBATIM, diarization: true, wordTimestamp: true } }
                    : { abortSignal: AbortSignal.timeout(120_000), automaticContinuation: false, maxOutputTokens: Math.min(65_536, options?.processingEnvelope?.maxAsrOutputTokens || 8192), responseMimeType: 'application/json' },
            }).catch((error: unknown) => {
                if (error && typeof error === 'object' && 'status' in error && error.status === 429) {
                    throw Object.assign(new Error('Gemini transcription returned HTTP 429.'), {
                        status: 429, providerRetryAfterMs: submissionThrottle(429),
                    });
                }
                throw error;
            });
            const usage: NonNullable<TranscriptionResult['usage']> = {
                measured: Number.isSafeInteger(response.usageMetadata?.promptTokenCount) && Number.isSafeInteger(response.usageMetadata?.candidatesTokenCount),
                inputTokens: response.usageMetadata?.promptTokenCount, outputTokens: response.usageMetadata?.candidatesTokenCount,
                thoughtTokens: response.usageMetadata?.thoughtsTokenCount, cachedInputTokens: response.usageMetadata?.cachedContentTokenCount,
                requestId: response.responseId, actualModel: response.modelVersion,
            };
            await options?.onUsage?.(usage);
            if (response.candidates?.some(candidate => ['MAX_TOKENS', 'CONTINUATION'].includes(candidate.finishReason || ''))) {
                throw new Error('Gemini returned a truncated transcript. Review the recording before retrying; automatic paid continuations are disabled.');
            }
            if (options?.billingReceiptId && response.candidates?.[0]?.finishReason !== 'STOP') throw new Error('Gemini did not return a complete transcript. Its provider outcome requires review.');

            let transcript: { languageCode: string; segments: TranscriptionSegment[] };
            let fallbackText = '';
            if (nativeTranscription) {
                const parts = response.candidates?.[0]?.content?.parts ?? [];
                transcript = parseNativeGeminiTranscript(
                    parts.flatMap(part => !part.thought && part.audioTranscription ? [part.audioTranscription] : []),
                    durationSeconds,
                );
                fallbackText = parts.filter(part => !part.thought).map(part => part.text ?? '').join('').trim();
            } else {
                const rawText = (response.text || '').trim().replace(/^```(?:json)?\n?|\n?```$/g, '');
                let parsed: unknown = null;
                try {
                    parsed = rawText ? (JSON.parse(rawText) as unknown) : null;
                } catch {
                    if (options?.billingReceiptId) throw new Error('Gemini returned malformed transcript JSON. No transcript has been accepted.');
                    logger.warn('[Gemini] Transcription response was not valid JSON; using untimed fallback.');
                    parsed = rawText;
                }
                transcript = parseGeminiTranscript(parsed, durationSeconds);
                // A valid JSON envelope containing zero speech segments is not itself speech.
                if (typeof parsed === 'string') fallbackText = parsed;
                else if (parsed && typeof parsed === 'object' && 'text' in parsed && typeof parsed.text === 'string') fallbackText = parsed.text;
            }

            const { languageCode, segments } = transcript;
            if (!segments.length && (options?.billingReceiptId || !fallbackText.trim())) throw emptyTranscriptError();
            logger.info(`[Gemini] Processed ${segments.length} segments. Language: ${languageCode}`);

            const finalSegments =
                segments.length > 0
                    ? segments
                    : [
                          {
                              speakerId: 'Unknown',
                              text: fallbackText,
                              start: 0,
                              end: durationSeconds ?? 0,
                              words: [],
                          } satisfies TranscriptionSegment,
                      ];

            return {
                provider: 'gemini',
                model,
                usage,
                text: finalSegments.map((s) => s.text).join(' '),
                languageCode,
                segments: finalSegments,
                transcriptionId: fileName,
            };
        } finally {
            // Always clean up the uploaded file; it would otherwise linger
            // (auto-expiry is 48h).
            try {
                await ai.files.delete({ name: fileName, config: { abortSignal: AbortSignal.timeout(15_000) } });
            } catch {
                logger.warn('[Gemini] Failed to delete uploaded audio file.');
            }
        }
    }

    async deleteTranscript(_transcriptionId: string): Promise<void> {
        // Gemini retains no separate transcript resource. transcribe() owns
        // its temporary audio upload and deletes it in finally, on success
        // or failure. Job runners call this shared hook after saving results;
        // deleting the same upload again produces a misleading 403.
    }
}

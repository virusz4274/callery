import { MAX_SEGMENT_CHANGES } from './transcript-edit-limits';
import { z } from 'zod';
import type { Recording, TranscriptionSegment, UpdateRecordingInput } from './db/types';
import { assertTranscriptEnvelope, defaultTranscriptEnvelope, transcriptRevision } from './transcription/ai-work-plan';

const SegmentChange = z.object({ index: z.number().int().min(0), text: z.string().trim().min(1).max(100_000).optional(), reset: z.literal(true).optional() })
    .strict().refine(value => (value.text !== undefined) !== (value.reset === true), 'Choose corrected text or reset.');
export const TranscriptCorrectionSchema = z.object({
    expectedActor: z.string().min(1).max(200), expectedRevision: z.string().regex(/^[a-f\d]{64}$/), expectedVersion: z.number().int().min(0),
    changes: z.array(SegmentChange).max(MAX_SEGMENT_CHANGES).default([]),
    speakerNames: z.record(z.string().min(1).max(200), z.string().trim().max(100)).optional(),
}).strict().refine(value => new Set(value.changes.map(change => change.index)).size === value.changes.length, 'A segment can be changed only once per save.');
export type TranscriptCorrectionInput = z.input<typeof TranscriptCorrectionSchema>;

export function prepareTranscriptCorrection(recording: Recording, input: z.output<typeof TranscriptCorrectionSchema>, actor: string, now = new Date()): UpdateRecordingInput | null {
    if (!recording.fullTranscript?.length) throw new Error('No transcript is available to edit.');
    if (recording.transcriptionStatus !== 'completed' || recording.transcriptionEnrichmentPending || recording.transcriptionQueuedJobId) {
        throw new Error('Finish or review the current processing job before editing this transcript.');
    }
    if (input.expectedRevision !== transcriptRevision(recording.fullTranscript) || input.expectedVersion !== (recording.transcriptEdit?.version ?? 0)) {
        throw new Error('This transcript changed. Keep your draft and reload before saving.');
    }
    const fullTranscript: TranscriptionSegment[] = structuredClone(recording.fullTranscript);
    let textChanged = false;
    for (const change of input.changes) {
        const segment = fullTranscript[change.index];
        if (!segment) throw new Error('A transcript segment no longer exists. Reload before saving.');
        const next = change.reset ? segment.source?.text ?? segment.text : change.text!;
        if (next === segment.text && !(change.reset && segment.source)) continue;
        textChanged = true;
        const source = segment.source ?? { text: segment.text, words: structuredClone(segment.words) };
        segment.text = next;
        segment.words = change.reset ? structuredClone(source.words) : [];
        if (change.reset) delete segment.source;
        else segment.source = source;
        delete segment.transliteratedText;
    }
    const speakerIds = new Set(fullTranscript.map(segment => segment.speakerId).filter(Boolean));
    const speakerNames = { ...recording.speakerNames };
    for (const [id, name] of Object.entries(input.speakerNames ?? {})) {
        if (!speakerIds.has(id)) throw new Error('A speaker no longer exists. Reload before saving.');
        if (name) Object.defineProperty(speakerNames, id, { value: name, enumerable: true, configurable: true, writable: true });
        else delete speakerNames[id];
    }
    if (!textChanged && JSON.stringify(speakerNames) === JSON.stringify(recording.speakerNames ?? {})) return null;
    if (textChanged) assertTranscriptEnvelope(fullTranscript.map(({ source: _source, ...segment }) => { void _source; return segment; }), defaultTranscriptEnvelope(recording.duration), 'summary');
    const revision = transcriptRevision(fullTranscript);
    return {
        fullTranscript, speakerNames,
        transcriptEdit: { version: (recording.transcriptEdit?.version ?? 0) + 1, updatedAt: now, updatedBy: actor },
        ...(textChanged ? {
            derivedContentStale: { summary: true, transliteration: true, embedding: true },
            searchIndex: { generation: `correction:${revision}`, transcriptRevision: revision, profileId: '', state: 'pending', totalPassages: 0, completedPassages: 0 },
        } : {}),
    };
}

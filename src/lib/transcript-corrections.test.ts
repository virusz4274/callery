import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { MAX_SEGMENT_CHANGES, segmentIndexFromInput } from './transcript-edit-limits';
import { prepareTranscriptCorrection, TranscriptCorrectionSchema } from './transcript-corrections';
import { transcriptRevision } from './transcription/ai-work-plan';
import { readerTranscript } from './transcript-content';
import { transcriptPlainText } from './transcript-export';
import type { Recording } from './db/types';

function fixture(): Recording {
    return { _id: new ObjectId(), authSubject: 'fixture-owner', duration: 60, transcriptionStatus: 'completed', summary: 'A fixture summary.',
        fullTranscript: [{ speakerId: 'A', text: 'Send the shipment on Fridey.', start: 1, end: 4, words: [{ text: 'Fridey', start: 3, end: 4 }], transliteratedText: 'Fixture transliteration' }],
        speakerNames: {}, tags: [], isStarred: false, isArchived: false } as unknown as Recording;
}
function input(recording: Recording, changes = [{ index: 0, text: 'Send the shipment on Friday.' }]) {
    return TranscriptCorrectionSchema.parse({ expectedActor: 'fixture-owner', expectedRevision: transcriptRevision(recording.fullTranscript!), expectedVersion: recording.transcriptEdit?.version ?? 0, changes });
}

test('corrections retain the first source, preserve timing and invalidate derived publication', () => {
    const original = fixture();
    const patch = prepareTranscriptCorrection(original, input(original), 'fixture-owner')!;
    assert.equal(original.fullTranscript![0].text, 'Send the shipment on Fridey.');
    assert.equal(patch.fullTranscript![0].source!.text, original.fullTranscript![0].text);
    assert.deepEqual(patch.fullTranscript![0].source!.words, original.fullTranscript![0].words);
    assert.deepEqual(patch.fullTranscript![0].words, []);
    assert.equal(patch.fullTranscript![0].start, 1);
    assert.equal(patch.fullTranscript![0].transliteratedText, undefined);
    assert.equal(patch.searchIndex!.state, 'pending');
    assert.deepEqual(patch.derivedContentStale, { summary: true, transliteration: true, embedding: true });
    const edited = { ...original, ...patch };
    const second = prepareTranscriptCorrection(edited, input(edited, [{ index: 0, text: 'Send the shipment next Friday.' }]), 'fixture-owner')!;
    assert.equal(second.fullTranscript![0].source!.text, original.fullTranscript![0].text);
    assert.equal(second.transcriptEdit!.version, 2);
});

test('reset restores source words and speaker aliases do not invalidate content or AI output', () => {
    const original = fixture();
    const edited = { ...original, ...prepareTranscriptCorrection(original, input(original), 'fixture-owner') };
    const reset = TranscriptCorrectionSchema.parse({ ...input(edited), changes: [{ index: 0, reset: true }] });
    const restored = prepareTranscriptCorrection(edited, reset, 'fixture-owner')!;
    assert.equal(restored.fullTranscript![0].text, original.fullTranscript![0].text);
    assert.deepEqual(restored.fullTranscript![0].words, original.fullTranscript![0].words);
    assert.equal(restored.fullTranscript![0].source, undefined);
    const aliases = prepareTranscriptCorrection(original, { ...input(original, []), speakerNames: { A: 'Fictional customer' } }, 'fixture-owner')!;
    assert.equal(aliases.searchIndex, undefined);
    assert.equal(aliases.derivedContentStale, undefined);
    assert.equal(transcriptRevision(aliases.fullTranscript!), transcriptRevision(original.fullTranscript!));
    assert.match(transcriptPlainText(aliases.fullTranscript!, false, aliases.speakerNames), /Fictional customer/);
});

test('stale versions, active work, invalid segment and speaker changes cannot overwrite a transcript', () => {
    const recording = fixture();
    assert.throws(() => prepareTranscriptCorrection(recording, { ...input(recording), expectedVersion: 5 }, 'fixture-owner'), /changed/);
    assert.throws(() => prepareTranscriptCorrection({ ...recording, transcriptionEnrichmentPending: true }, input(recording), 'fixture-owner'), /processing/);
    assert.throws(() => prepareTranscriptCorrection(recording, input(recording, [{ index: 99, text: 'Unknown' }]), 'fixture-owner'), /segment/);
    assert.throws(() => prepareTranscriptCorrection(recording, { ...input(recording), speakerNames: { missing: 'Fictional' } }, 'fixture-owner'), /speaker/);
    assert.equal(TranscriptCorrectionSchema.safeParse({ ...input(recording), changes: [{ index: 0, text: 'one' }, { index: 0, text: 'two' }] }).success, false);
});

test('reader projections never disclose provider originals or edit identities', () => {
    const recording = fixture();
    const patch = prepareTranscriptCorrection(recording, input(recording), 'private-editor')!;
    const projected = readerTranscript(patch.fullTranscript)!;
    assert.equal(projected[0].text, 'Send the shipment on Friday.');
    assert.equal(JSON.stringify(projected).includes('source'), false);
    assert.equal(JSON.stringify(projected).includes('Fridey'), false);
    assert.equal(JSON.stringify(projected).includes('private-editor'), false);
});

test('reset restores word timing even after the user manually typed the original text again', () => {
    const original = fixture();
    const corrected = { ...original, ...prepareTranscriptCorrection(original, input(original), 'fixture-owner') };
    const retyped = { ...corrected, ...prepareTranscriptCorrection(corrected, input(corrected, [{ index: 0, text: original.fullTranscript![0].text }]), 'fixture-owner') };
    assert.deepEqual(retyped.fullTranscript![0].words, []);
    const reset = TranscriptCorrectionSchema.parse({ ...input(retyped), changes: [{ index: 0, reset: true }] });
    const restored = prepareTranscriptCorrection(retyped, reset, 'fixture-owner')!;
    assert.deepEqual(restored.fullTranscript![0].words, original.fullTranscript![0].words);
    assert.equal(restored.fullTranscript![0].source, undefined);
});

test('editor navigation preserves the last valid segment and the shared save limit includes resets', () => {
    for (const value of ['', '1.5', '0', '3']) assert.equal(segmentIndexFromInput(value, 2, 1), 1);
    assert.equal(segmentIndexFromInput('1', 2, 1), 0);
    const changes = Array.from({ length: MAX_SEGMENT_CHANGES }, (_, index) => ({ index, reset: true }));
    const base = input(fixture(), []);
    assert.ok(TranscriptCorrectionSchema.safeParse({ ...base, changes }).success);
    assert.equal(TranscriptCorrectionSchema.safeParse({ ...base, changes: [...changes, { index: changes.length, text: 'Correction' }] }).success, false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { toRecordingListResponse, toRecordingResponse, toRecordingStatusResponse } from '../converters';
import type { Recording } from '../types';
import { recordingContentChanged } from '@/lib/recording-refresh';
import { recordingPreview } from '@/lib/recording-summary';
import { RECORDING_LIST_PROJECTION, RECORDING_STATUS_PROJECTION } from './list-projection';

test('list and status responses preserve transcript availability and preview without returning transcript content', () => {
    const now = new Date('2026-11-25T12:00:00Z');
    const row: Recording = {
        _id: new ObjectId(), authSubject: 'owner', contactId: null, contactName: 'Fixture', phoneNumber: '', normalizedPhoneNumber: '',
        r2Key: 'fixture.wav', fileName: 'fixture.wav', standardizedDisplayName: 'fixture', fileSize: 100, mimeType: 'audio/wav',
        duration: 15, createdAt: now, updatedAt: now, recordedAt: now, transcriptionStatus: 'pending',
        transcriptionEnrichmentPending: true, transcriptionQueuedJobId: 'enrichment',
        fullTranscript: [{ speakerId: 'speaker', start: 0, end: 1, text: 'A corrected excerpt', words: [] }],
        tags: [], isStarred: false, isArchived: false,
    };
    const projected = { ...row, fullTranscript: undefined, hasTranscript: true, transcriptExcerpt: 'A corrected excerpt' };
    const listed = toRecordingListResponse(projected);
    const status = toRecordingStatusResponse(projected);
    assert.equal('fullTranscript' in listed, false);
    assert.equal('fullTranscript' in status, false);
    assert.equal('fullTranscript' in RECORDING_LIST_PROJECTION, false);
    assert.equal('fullTranscript' in RECORDING_STATUS_PROJECTION, false);
    assert.equal(recordingPreview(listed), 'A corrected excerpt');
    assert.deepEqual(listed.processingProgress, { transcriptAvailable: true, enrichmentState: 'pending' });
    assert.equal(recordingContentChanged(listed, status), true);
    const detail = toRecordingResponse(row);
    assert.equal(detail.fullTranscript?.[0].text, 'A corrected excerpt');
    assert.equal(recordingContentChanged(detail, status), false);
    assert.equal(recordingContentChanged(detail, { ...status, transcriptionStatus: 'completed', processingStatus: undefined,
        processingProgress: { transcriptAvailable: true, enrichmentState: 'completed' } }), true);
});

test('polling exposes a resume option only for a failed correction refresh and keeps its operation ID private', () => {
    const row = {
        _id: new ObjectId(), updatedAt: new Date(), transcriptionStatus: 'failed', transcriptionEnrichmentPending: true,
        processingStatus: { stage: 'summary', state: 'failed', retryAction: 'resume_enrichment', providerOutcome: 'responded' },
    } as Recording;
    assert.equal(toRecordingStatusResponse(row).canResumeTranscriptRefresh, false);
    row.transcriptRefresh = { id: 'fixture-correction', transcriptRevision: 'revision', steps: { summary: true } };
    const status = toRecordingStatusResponse(row);
    assert.equal(status.canResumeTranscriptRefresh, true);
    assert.equal('transcriptRefresh' in status, false);
    assert.equal(RECORDING_STATUS_PROJECTION['transcriptRefresh.id'], 1);
    assert.equal(toRecordingStatusResponse({ ...row, transcriptionQueuedJobId: 'queued' }).canResumeTranscriptRefresh, false);
});

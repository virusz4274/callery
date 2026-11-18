import test from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSemanticResult, recordingSearchChanged } from './cache';
import type { RecordingResponse } from '@/lib/db/types';

test('correction invalidation discards stale excerpts without starting another search', () => {
    const cached = { success: true, results: [{ id: 'fixture' } as RecordingResponse], matches: { fixture: [{ text: 'old text', segmentIndex: 0, transcriptRevision: 'old' }] }, totalCount: 1, hasMore: true };
    const invalidated = invalidateSemanticResult(cached)!;
    assert.deepEqual(invalidated.results, []); assert.deepEqual(invalidated.matches, {}); assert.equal(invalidated.totalCount, 0);
    assert.equal(invalidated.invalidated, true); assert.equal(invalidated.hasMore, false);
    assert.equal(cached.matches.fixture[0].text, 'old text');
    assert.equal(invalidateSemanticResult(undefined), undefined);
});
test('source and organization changes invalidate search while playback and polling do not', () => {
    const previous = { transcriptRevision: 'same', tags: ['Work'], isStarred: false, isArchived: false } as RecordingResponse;
    assert.equal(recordingSearchChanged(previous, { ...previous, playbackUrl: 'new signed URL' }), false);
    for (const patch of [{ transcriptRevision: 'new' }, { isStarred: true }, { isArchived: true }, { tags: ['Other'] }]) {
        assert.equal(recordingSearchChanged(previous, { ...previous, ...patch }), true);
    }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRecordingsQuery, recordingPhonePattern } from './query-utils';

test('both listing and counting compare normalized phone values for phone-only input', () => {
    assert.equal(recordingPhonePattern('PO4827'), undefined);
    assert.equal(recordingPhonePattern('...'), undefined);
    for (const search of ['+12025550100', '+1 (202) 555-0100', '(202) 555 0100']) {
        const query = buildRecordingsQuery('owner', { search, limit: 10 });
        assert.deepEqual(query, buildRecordingsQuery('owner', { search }));
        const pattern = (query.$or as { normalizedPhoneNumber?: { $regex: string } }[]).find(item => item.normalizedPhoneNumber)?.normalizedPhoneNumber?.$regex;
        assert.ok(pattern);
        assert.match('+12025550100', new RegExp(pattern));
        assert.doesNotMatch('+12025550123', new RegExp(pattern));
    }
});

test('needs transcription is applied to both list and count queries with the same owner and filters', () => {
    const filters = { needsTranscription: true, contactId: '507f1f77bcf86cd799439011', startDate: '2026-10-01', search: 'payment' };
    const query = buildRecordingsQuery('owner', { ...filters, limit: 10, skip: 10 });
    assert.deepEqual(query, buildRecordingsQuery('owner', filters));
    assert.equal(query.authSubject, 'owner');
    assert.deepEqual(query.transcriptionStatus, { $ne: 'completed' });
    assert.deepEqual(query.isArchived, { $ne: true });
    assert.equal(String(query.contactId), filters.contactId);
    assert.ok(query.recordedAt);
    assert.ok(query.$or);
    assert.equal(buildRecordingsQuery('owner', {}).transcriptionStatus, undefined);
});

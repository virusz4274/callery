import test from 'node:test';
import assert from 'node:assert/strict';
import { TagsSchema, organizationFilter } from './recording-metadata';
import { buildRecordingsQuery } from './db/recordings/query-utils';

test('archive selectors default to active and can select archived or all recordings', () => {
    assert.deepEqual(organizationFilter(), { isArchived: { $ne: true } });
    assert.deepEqual(organizationFilter({ archiveState: 'active' }), { isArchived: { $ne: true } });
    assert.deepEqual(organizationFilter({ archiveState: 'archived' }), { isArchived: true });
    assert.deepEqual(organizationFilter({ archiveState: 'all' }), {});
    assert.deepEqual(organizationFilter({ archiveState: 'all', isStarred: false }), { isStarred: false });
});
test('tags are bounded, trimmed and deduplicated and every filter tag is literal', () => {
    assert.deepEqual(TagsSchema.parse([' Work ', 'work', 'Friday']), ['work', 'Friday']);
    assert.equal(TagsSchema.safeParse(['x'.repeat(65)]).success, false);
    assert.equal(TagsSchema.safeParse(['injected\nvalue']).success, false);
    const filter = organizationFilter({ tags: ['Sales.*', '2026'] });
    assert.deepEqual(filter.$and, [{ tags: { $regex: '^Sales\\.\\*$', $options: 'i' } }, { tags: { $regex: '^2026$', $options: 'i' } }]);
});
test('recording filters combine owner, archive, star and all-tag constraints with text search', () => {
    const query = buildRecordingsQuery('fixture-owner', { archiveState: 'archived', isStarred: true, tags: ['Work'], search: 'Friday' });
    assert.equal(query.authSubject, 'fixture-owner');
    assert.equal(query.isArchived, true);
    assert.equal(query.isStarred, true);
    assert.ok(Array.isArray(query.$and));
    assert.ok(Array.isArray(query.$or));
});

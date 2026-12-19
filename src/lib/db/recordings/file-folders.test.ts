import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId, type Db } from 'mongodb';
import { FILE_TREE_PROJECTION, isFileFolderPath, listFileFolder, readFileFolderCursor } from './file-folders';

test('file folder cursor is bound to its path and seeks past equal call dates by recording ID', async () => {
    const contactId = new ObjectId('000000000000000000000010');
    const ids = ['000000000000000000000003', '000000000000000000000002', '000000000000000000000001'].map(value => new ObjectId(value));
    const recordedAt = new Date(2026, 5, 27, 12);
    const rows = ids.map(_id => ({ _id, authSubject: 'owner', contactId, contactName: 'Fixture', phoneNumber: '', recordedAt, fileSize: 512 }));
    const path = [`contact-${contactId}`, '2026', '06'];
    let reads = 0;
    const db = { collection: (name: string) => name === 'contacts' ? { find: () => ({ toArray: async () => [{ _id: contactId, authSubject: 'owner', name: 'Renamed fixture' }] }) } : ({ find(filter: Record<string, unknown>, options: Record<string, unknown>) {
        assert.equal(filter.authSubject, 'owner');
        assert.deepEqual(filter.isArchived, { $ne: true });
        assert.deepEqual(filter.contactId, contactId);
        assert.deepEqual(options.projection, FILE_TREE_PROJECTION);
        const page = reads++ === 0 ? rows : rows.slice(2);
        if (reads === 2) assert.deepEqual(filter.$or, [{ recordedAt: { $lt: recordedAt } }, { recordedAt, _id: { $lt: ids[1] } }]);
        return { sort(sort: object) {
            assert.deepEqual(sort, { recordedAt: -1, _id: -1 });
            return page;
        } };
    } }) } as unknown as Db;
    const first = await listFileFolder('owner', path, null, 2, db);
    assert.deepEqual(first.items.map(item => item.recordingId), ids.slice(0, 2).map(String));
    assert.deepEqual(first.folders.map(folder => folder.name), ['Home', 'Renamed fixture', '2026', '06']);
    assert.ok(first.nextCursor);
    assert.equal(readFileFolderCursor(first.nextCursor, path.slice(0, 2)), null);
    const cursor = readFileFolderCursor(first.nextCursor, path);
    assert.ok(cursor);
    const second = await listFileFolder('owner', path, cursor, 2, db);
    assert.deepEqual(second.items.map(item => item.recordingId), [String(ids[2])]);
    assert.equal(second.nextCursor, null);
    assert.equal(isFileFolderPath([...path, 'invalid']), false);
});

test('unlinked calls sharing a number retain their names regardless of folder page size', async () => {
    const rows = ['Taylor', 'Sky'].map((contactName, index) => ({
        _id: new ObjectId(), authSubject: 'owner', contactId: null, phoneNumber: '+12025550100',
        recordedAt: new Date(2026, 5, 27 - index, 12), fileSize: 512, contactName,
    }));
    const path = ['phone-+12025550100', '2026', '06'];
    const db = { collection: () => ({ find: (filter: { $or?: unknown }) => ({
        sort: () => filter.$or ? rows.slice(1) : rows,
    }) }) } as unknown as Db;
    const together = await listFileFolder('owner', path, null, 2, db);
    assert.deepEqual(together.items.map(node => node.name), ['Taylor', 'Sky']);
    const first = await listFileFolder('owner', path, null, 1, db);
    const last = await listFileFolder('owner', path, readFileFolderCursor(first.nextCursor!, path), 1, db);
    assert.deepEqual(last.folders, first.folders);
    assert.deepEqual([...first.items, ...last.items], together.items);
});

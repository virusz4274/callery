import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db, Document } from 'mongodb';
import { createTeamRetentionPreview, requireTeamRetentionPreview } from './retention-preview';

test('company retention confirmation is bound to the reviewed policy, administrator and archive impact', async () => {
    let count = 2;
    const bytes = 1234;
    const matches: unknown[] = [];
    const db = { collection: () => ({ aggregate: (pipeline: Document[]) => {
        matches.push(pipeline[0].$match);
        return { async next() { return { count, bytes }; } };
    } }) } as unknown as Db;
    const preview = await createTeamRetentionPreview(db, 'reviewer', 'never', '3m');
    assert.equal(preview.count, 2);
    assert.equal(preview.bytes, 1234);

    await assert.rejects(requireTeamRetentionPreview(db, 'reviewer', 'never', '3m'), /Review the retention impact/);
    await assert.rejects(requireTeamRetentionPreview(db, 'other-admin', 'never', '3m', preview.token), /could not be verified/);
    await assert.rejects(requireTeamRetentionPreview(db, 'reviewer', '6m', '3m', preview.token), /policy changed/);
    await assert.rejects(requireTeamRetentionPreview(db, 'reviewer', 'never', '6m', preview.token), /policy changed/);
    const [header, payload, signature] = preview.token.split('.');
    const modifiedToken = `${header}.${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    await assert.rejects(requireTeamRetentionPreview(db, 'reviewer', 'never', '3m', modifiedToken), /could not be verified/);

    assert.deepEqual(await requireTeamRetentionPreview(db, 'reviewer', 'never', '3m', preview.token), {
        count, bytes, cutoff: preview.cutoff,
    });
    const eligible = { recordedAt: { $lt: new Date(preview.cutoff) }, apiDeletion: { $exists: false } };
    assert.deepEqual(matches, [eligible, eligible]);
    count++;
    await assert.rejects(requireTeamRetentionPreview(db, 'reviewer', 'never', '3m', preview.token), /archive changed/);
});

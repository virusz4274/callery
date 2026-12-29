import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { requestStorageReview, StorageRecoveryChoices } from './storage-recovery';

const files = [6144, 3072, 2048].map((bytes, i) => ({
    bytes, id: String(i).repeat(24), name: ['Newest.wav', 'Priority.wav', 'Small.wav'][i],
    createdAt: '2099-01-0' + (3 - i) + 'T00:00:00.000Z', pinned: i === 1, keep: i > 0,
}));
const review = { version: 'a'.repeat(64), deadline: '2099-01-31T17:15:00.000Z', capacityBytes: 8192, files };
const render = (data: typeof review) => renderToStaticMarkup(createElement(StorageRecoveryChoices, {
    review: data, onSave() {}, saving: false, saved: false,
}));

test('a saved pin displaces a larger new upload while smaller unpinned recordings still fit', () => {
    const html = render(review);
    assert.match(html, /3 KiB pinned out of 8 KiB covered/);
    assert.match(html, /2 kept · 1 marked for removal · 6 KiB \(6,144 bytes\)/);
    const [newest, priority, small] = html.match(/<li>.*?<\/li>/g)!;
    assert.match(newest, /Newest.wav.*Marked for removal/);
    assert.match(newest, /disabled=""/);
    assert.match(newest, /Unpin another recording/);
    assert.match(priority, /checked="".*Priority.wav.*Pinned/);
    assert.match(small, /Small.wav.*Kept automatically/);
    assert.doesNotMatch(html, /a{64}|0{24}/);
});

test('Founder with zero covered bytes sees all at-risk files and no false protection option', () => {
    const html = render({ ...review, capacityBytes: 0, files: files.map(row => ({ ...row, pinned: false, keep: false })) });
    assert.match(html, /0 B of covered storage/);
    assert.match(html, /0 kept · 3 marked for removal/);
    assert.equal(html.match(/Marked for removal/g)?.length, 3);
    assert.doesNotMatch(html, /checkbox|Save priorities|Kept automatically/);
});

test('expired reviews keep the removal list readable without an unusable save action', () => {
    const html = render({ ...review, deadline: '2001-01-01T00:00:00.000Z' });
    assert.match(html, /recovery deadline has passed/);
    assert.match(html, /Newest.wav.*Marked for removal/);
    assert.doesNotMatch(html, /checkbox|Save priorities/);
});

test('large reviews render one page while accounting for all recordings', () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ ...files[0], id: String(i), pinned: false, name: 'Audio-' + i }));
    const html = render({ ...review, files: many });
    assert.match(html, /Page 1 of 13/);
    assert.match(html, /Search by file name/);
    assert.match(html, /1 kept · 100 marked for removal/);
    assert.equal(html.match(/<li>/g)?.length, 8);
    assert.doesNotMatch(html, /Audio-100/);
});

test('the authenticated request submits only this review’s version and selected pins and propagates stale state', async t => {
    const change = { version: 'b'.repeat(64), pinned: [files[1].id] };
    const original = { ...review, version: change.version, files: files.map((row, i) => ({ ...row, keep: i !== 1, pinned: false })) };
    const outcomes = [Response.json(original), Response.json(review), Response.json({ error: 'stale' }, { status: 409 })];
    const fetch = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(url, '/api/billing/storage-recovery');
        assert.equal(init?.credentials, 'include');
        assert.equal(init?.cache, 'no-store');
        assert.equal(init?.method, outcomes.length === 3 ? 'GET' : 'PATCH');
        if (init.method === 'PATCH') assert.deepEqual(JSON.parse(String(init.body)), change);
        return outcomes.shift()!;
    });
    assert.deepEqual(await requestStorageReview(), original);
    assert.deepEqual(await requestStorageReview(change), review);
    await assert.rejects(requestStorageReview(change), { status: 409 });
    assert.equal(fetch.mock.callCount(), 3);
});

test('inconsistent removal previews and oversized selections fail before rendering', async t => {
    const outcomes = [
        { ...review, files: files.map(file => ({ ...file, keep: true })) },
        { ...review, files: files.map(file => ({ ...file, pinned: true })) },
    ];
    t.mock.method(globalThis, 'fetch', async () => Response.json(outcomes.shift()));
    await assert.rejects(requestStorageReview(), /Storage review changed/);
    await assert.rejects(requestStorageReview(), /storage limit/);
});

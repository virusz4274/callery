import test from 'node:test';
import assert from 'node:assert/strict';
import { localValueStore } from './use-local-storage';

test('stale tabs edit the current saved views and delayed events never write a snapshot back', async () => {
    const key = 'saved-views:owner';
    const values = new Map([[key, '["A"]'], ['saved-views:other', '["other"]']]);
    const localStorage = {
        getItem: (name: string) => values.get(name) ?? null,
        setItem: (name: string, value: string) => values.set(name, value),
    };
    let pending = Promise.resolve();
    const locks = { request(name: string, write: () => void) {
        assert.equal(name, key);
        return pending = pending.then(write);
    } };
    const tab = () => Object.assign(new EventTarget(), { localStorage, navigator: { locks } }) as unknown as Window;
    const a = tab(), b = tab();
    const first = localValueStore<string[]>(key, [], a), second = localValueStore<string[]>(key, [], b);
    const unsubscribe = first.subscribe(() => {});
    const stop = second.subscribe(() => {});
    first.set(views => views.filter(view => view !== 'A'));
    first.set(views => ['B', ...views]);
    await pending;
    assert.deepEqual(second.getSnapshot(), ['A']);
    second.set(views => ['C', ...views]);
    await pending;
    a.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: '["B"]' }));
    b.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: '[]' }));
    assert.deepEqual(first.getSnapshot(), ['C', 'B']);
    assert.deepEqual(second.getSnapshot(), ['C', 'B']);
    for (let i = 0; i < 12; i++) (i % 2 ? first : second).set(current => [String(i), ...current].slice(0, 10));
    await pending;
    assert.deepEqual(JSON.parse(values.get(key)!), ['11', '10', '9', '8', '7', '6', '5', '4', '3', '2']);
    assert.equal(values.get('saved-views:other'), '["other"]');
    unsubscribe(); stop();
});

test('functional updates keep the latest in-memory value if browser persistence is unavailable', () => {
    const tab = Object.assign(new EventTarget(), {
        localStorage: { getItem: () => '[]', setItem() { throw new Error('Storage unavailable'); } }, navigator: {},
    }) as unknown as Window;
    const store = localValueStore<string[]>('views', [], tab);
    store.set(current => ['A', ...current]);
    store.set(current => ['B', ...current]);
    assert.deepEqual(store.getSnapshot(), ['B', 'A']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { savedViewStore } from './use-saved-views';

const view = (id: string) => ({ id, name: id, sortBy: 'date' as const, sortOrder: 'desc' as const });
const oldKey = 'callery:recordings:saved-views:owner';

function fixture() {
    const values = new Map<string, string>();
    let beforeWrite: (() => void) | undefined;
    const localStorage = {
        get length() { return values.size; },
        key: (i: number) => [...values.keys()][i] ?? null,
        getItem: (name: string) => values.get(name) ?? null,
        setItem(name: string, value: string) {
            const concurrent = beforeWrite;
            beforeWrite = undefined;
            concurrent?.();
            values.set(name, value);
        },
        removeItem: (name: string) => values.delete(name),
    };
    const open = (owner = 'owner') => {
        const tab = Object.assign(new EventTarget(), { localStorage, navigator: {} }) as unknown as Window;
        const store = savedViewStore(owner, tab);
        const stop = store.subscribe(() => {});
        return {
            ...store, stop,
            ids: () => store.getSnapshot().map(item => item.id),
            refresh: (key: string | null = null) => tab.dispatchEvent(Object.assign(new Event('storage'), { key })),
        };
    };
    return { values, open, interleave(action: () => void) { beforeWrite = action; } };
}

test('two tabs without Web Locks save before either receives a storage event', () => {
    const f = fixture();
    const first = f.open(), second = f.open();
    f.interleave(() => second.add(view('B')));
    first.add(view('A'));
    // Both writers saw an empty list. Their tie must resolve the same way after reload.
    const [a, b] = [...f.values.keys()];
    second.refresh(b);
    first.refresh(a);
    assert.deepEqual(first.ids(), ['A', 'B']);
    assert.deepEqual(second.ids(), first.ids());
    assert.deepEqual(f.open().ids(), first.ids());
    f.interleave(() => second.remove('A'));
    first.add(view('C'));
    assert.deepEqual(f.open().ids(), ['C', 'B']);
});

test('a stale save cannot resurrect a deleted legacy view or overwrite another account', () => {
    const f = fixture();
    f.values.set(oldKey, JSON.stringify([view('A'), { ...view('B'), tags: ['follow,up'] }]));
    const first = f.open(), second = f.open(), other = f.open('owner:second');
    assert.deepEqual(first.getSnapshot()[1].tags, ['follow,up']);
    other.add(view('A'));
    f.interleave(() => first.remove('A'));
    second.add(view('C'));
    first.refresh(oldKey);
    assert.deepEqual(first.ids(), ['C', 'B']);
    assert.deepEqual(f.open().ids(), ['C', 'B']);
    assert.deepEqual(f.open('owner:second').ids(), ['A']);
    const unrelated = [...f.values.keys()].find(key => key.includes('owner%3Asecond'))!;
    const snapshot = first.getSnapshot();
    first.refresh(unrelated);
    assert.equal(first.getSnapshot(), snapshot);
    first.stop();
    second.remove('B');
    assert.equal(f.values.has(oldKey), false);
    assert.deepEqual(f.open().ids(), ['C']);
    f.values.clear();
    first.refresh();
    second.refresh();
    assert.equal(first.getSnapshot(), snapshot);
    assert.deepEqual(second.ids(), []);
});

test('the ten-view limit evicts entries permanently, including through simultaneous saves', () => {
    const f = fixture();
    f.values.set(oldKey, JSON.stringify([view('old')]));
    const first = f.open(), second = f.open();
    for (let i = 1; i <= 9; i++) first.add(view(String(i)));
    f.interleave(() => second.add(view('B')));
    first.add(view('A'));
    assert.deepEqual(f.open().ids(), ['A', 'B', '9', '8', '7', '6', '5', '4', '3', '2']);
    first.remove('A');
    assert.deepEqual(f.open().ids(), ['B', '9', '8', '7', '6', '5', '4', '3', '2']);
});

test('unavailable storage retains changes for the tab and corrupt entries do not hide valid views', () => {
    const f = fixture();
    f.values.set(oldKey, '[]');
    f.values.set('callery:recordings:view:owner:invalid', '{');
    const tab = f.open();
    tab.add(view('ok'));
    assert.deepEqual(f.open().ids(), ['ok']);
    f.interleave(() => { throw new Error('Storage full'); });
    tab.add(view('second'));
    tab.add(view('third'));
    tab.remove('second');
    tab.refresh();
    assert.deepEqual(tab.ids(), ['third', 'ok']);
    assert.deepEqual(f.open().ids(), ['ok']);
});

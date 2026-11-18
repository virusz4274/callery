import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleWorkspaceReturnFocus, type WorkspaceReturnFocusHost } from './workspace-return-focus';

function fixture() {
    let nextId = 0;
    const frames = new Map<number, FrameRequestCallback>();
    let listener: ((event: Pick<Event, 'isTrusted'>) => void) | undefined;
    let animations: Animation[] = [];
    let active = 'dialog';
    let restores = 0;
    const target = { isConnected: true, focus: () => { active = 'caller'; restores++; } };
    const host: WorkspaceReturnFocusHost = {
        requestFrame(callback) { const id = ++nextId; frames.set(id, callback); return id; },
        cancelFrame(id) { frames.delete(id); }, animations: () => animations,
        listenForInput(callback) { listener = callback; return () => { if (listener === callback) listener = undefined; }; },
    };
    const tick = () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(0); };
    const animation = (iterations = 1) => {
        let resolve!: () => void;
        let reject!: (reason?: unknown) => void;
        const value = { playState: 'running', playbackRate: 1, effect: { getComputedTiming: () => ({ iterations, endTime: iterations === Infinity ? Infinity : 100 }) },
            finished: new Promise<void>((done, failed) => { resolve = done; reject = failed; }) };
        animations.push(value as unknown as Animation);
        return { value: value as unknown as Animation, finish() { value.playState = 'finished'; resolve(); }, cancel() { value.playState = 'idle'; reject(new Error('Synthetic cancellation')); } };
    };
    return { host, target, tick, animation, input: (trusted = true) => listener?.({ isTrusted: trusted }),
        setActive: (value: string) => { active = value; }, get active() { return active; }, get restores() { return restores; },
        get frames() { return frames.size; }, get listening() { return !!listener; }, setAnimations: (value: Animation[]) => { animations = value; } };
}

test('caller focus is restored again after a finite transition and competing grid restoration', async () => {
    const f = fixture();
    const transition = f.animation();
    let initialReturns = 0;
    scheduleWorkspaceReturnFocus(f.target, () => { initialReturns++; }, f.host);
    f.tick(); f.tick();
    assert.equal(f.active, 'caller'); assert.equal(initialReturns, 1);
    f.setActive('grid-row');
    transition.finish(); await Promise.resolve(); await Promise.resolve();
    f.tick(); f.tick();
    assert.equal(f.active, 'caller'); assert.equal(f.restores, 2); assert.equal(f.listening, false);
});

test('trusted keyboard or pointer input cancels focus while initial scroll/history work still runs', async () => {
    for (const beforeInitial of [true, false]) {
        const f = fixture(); const transition = f.animation(); let initialReturns = 0;
        scheduleWorkspaceReturnFocus(f.target, () => { initialReturns++; }, f.host);
        if (beforeInitial) { f.input(); f.setActive('user-selected-control'); }
        f.tick(); f.tick();
        if (!beforeInitial) { f.input(); f.setActive('user-selected-control'); }
        transition.finish(); await Promise.resolve(); await Promise.resolve(); f.tick(); f.tick();
        assert.equal(f.active, 'user-selected-control'); assert.equal(initialReturns, 1);
        assert.equal(f.restores, beforeInitial ? 0 : 1);
    }
});

test('infinite and paused animations do not delay final focus; untrusted events do not cancel it', () => {
    const f = fixture(); const infinite = f.animation(Infinity);
    f.setAnimations([infinite.value, { playState: 'paused', playbackRate: 1 } as Animation, { playState: 'running', playbackRate: 0 } as Animation]);
    scheduleWorkspaceReturnFocus(f.target, () => {}, f.host);
    f.input(false); f.tick(); f.tick(); f.setActive('grid-row'); f.tick();
    assert.equal(f.active, 'caller'); assert.equal(f.restores, 2);
});

test('cleanup cancels both frame phases and detached callers are never focused', async () => {
    const early = fixture(); let initialReturns = 0;
    const stop = scheduleWorkspaceReturnFocus(early.target, () => { initialReturns++; }, early.host);
    stop(); early.tick(); early.tick();
    assert.equal(early.restores, 0); assert.equal(initialReturns, 0); assert.equal(early.listening, false);
    const late = fixture(); const transition = late.animation();
    const cancel = scheduleWorkspaceReturnFocus(late.target, () => {}, late.host);
    late.tick(); late.tick(); cancel(); late.setActive('new-workspace'); transition.finish();
    await Promise.resolve(); await Promise.resolve(); late.tick(); late.tick();
    assert.equal(late.active, 'new-workspace'); assert.equal(late.restores, 1);
    assert.equal(late.frames, 0);
    const detached = fixture(); detached.target.isConnected = false;
    scheduleWorkspaceReturnFocus(detached.target, () => {}, detached.host); detached.tick(); detached.tick();
    assert.equal(detached.restores, 0);
});

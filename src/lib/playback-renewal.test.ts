import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaybackAccessError, PlaybackRenewal, renewAudioSource, type PlaybackDescriptor, type PlaybackMedia } from './playback-renewal';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

test('near-expiry renewal deduplicates play, seek and focus checks and publishes fresh descriptors', async () => {
    let now = 1000, calls = 0;
    const controller = new PlaybackRenewal(async () => ({ playbackUrl: `source-${++calls}`, expiresAt: now + 300_000 }), () => now);
    await Promise.all([controller.renew(), controller.renew(), controller.renew()]);
    assert.equal(calls, 1);
    await controller.renew(); assert.equal(calls, 1);
    now += 270_000;
    await Promise.all([controller.renew(), controller.renew()]);
    assert.equal(calls, 2); assert.equal(controller.getSnapshot().descriptor?.playbackUrl, 'source-2');
});

test('disposed account/recording requests cannot publish even when transport ignores abort', async () => {
    const oldResponse = deferred<PlaybackDescriptor>();
    let signal: AbortSignal | undefined;
    const old = new PlaybackRenewal(async value => { signal = value; return oldResponse.promise; }, () => 0);
    const request = old.renew(); await Promise.resolve(); old.cancel();
    const current = new PlaybackRenewal(async () => ({ playbackUrl: 'new-account-source', expiresAt: 100_000 }), () => 0);
    await current.renew(); oldResponse.resolve({ playbackUrl: 'old-account-source', expiresAt: 100_000 }); await request;
    assert.equal(signal?.aborted, true);
    assert.equal(old.getSnapshot().descriptor, null);
    assert.equal(current.getSnapshot().descriptor?.playbackUrl, 'new-account-source');
});

test('media failure has one automatic recovery and cannot loop through newly signed URLs', async () => {
    let calls = 0;
    const controller = new PlaybackRenewal(async () => ({ playbackUrl: `source-${++calls}`, expiresAt: 100_000 }), () => 0);
    await controller.renew(); await controller.recover(); await controller.recover();
    assert.equal(calls, 2); assert.match(controller.getSnapshot().error!, /could not be loaded/);
    controller.played(); await controller.recover();
    assert.equal(calls, 3);
});

test('401, 403 and 404 discard signed playback access, while transient failures retain the current source', async () => {
    for (const status of [401, 403, 404, 503] as const) {
        let fail = false, stopped = false;
        const controller = new PlaybackRenewal(async () => {
            if (fail) throw status === 503 ? new Error('Synthetic offline response') : new PlaybackAccessError(status);
            return { playbackUrl: 'old-source', expiresAt: 100_000 };
        }, () => 0);
        await controller.renew();
        const unsubscribe = controller.subscribe(() => { if (!controller.getSnapshot().descriptor) stopped = true; });
        fail = true; await controller.renew(true);
        assert.equal(controller.getSnapshot().descriptor?.playbackUrl ?? null, status === 503 ? 'old-source' : null);
        assert.equal(stopped, status !== 503);
        assert.ok(controller.getSnapshot().error);
        unsubscribe();
    }
});

class AudioFixture extends EventTarget implements PlaybackMedia {
    currentTime = 42; duration = 120; playbackRate = 1.5; paused = false; ended = false; src = 'old'; loads = 0; plays = 0;
    load() { this.loads++; this.currentTime = 0; this.playbackRate = 1; this.paused = true; this.dispatchEvent(new Event('pause')); }
    async play() { this.plays++; this.paused = false; }
}

test('explicit source loading preserves position, rate and playing state without persisting reset zero', async () => {
    const audio = new AudioFixture(), changing = { current: false };
    const saved: number[] = [];
    audio.addEventListener('pause', () => { if (!changing.current) saved.push(audio.currentTime); });
    const cleanup = renewAudioSource(audio, 'fresh', changing);
    assert.equal(audio.loads, 1); assert.equal(audio.src, 'fresh'); assert.equal(changing.current, true);
    assert.deepEqual(saved, []);
    audio.dispatchEvent(new Event('loadedmetadata')); await Promise.resolve();
    assert.equal(audio.currentTime, 42); assert.equal(audio.playbackRate, 1.5); assert.equal(audio.plays, 1); assert.equal(changing.current, false);
    cleanup();
});

test('paused playback remains paused and a seek during renewal overrides the saved position', () => {
    const audio = new AudioFixture(), changing = { current: false };
    audio.paused = true;
    const cleanup = renewAudioSource(audio, 'fresh', changing, { desiredTime: () => 80 });
    audio.dispatchEvent(new Event('loadedmetadata'));
    assert.equal(audio.currentTime, 80); assert.equal(audio.playbackRate, 1.5); assert.equal(audio.plays, 0);
    cleanup();
});

test('source failures release persistence suspension and cancelled loads cannot seek another recording', () => {
    const audio = new AudioFixture(), changing = { current: false };
    let errors = 0;
    const cleanup = renewAudioSource(audio, 'fresh', changing, { onError: () => { errors++; } });
    audio.dispatchEvent(new Event('error'));
    assert.equal(changing.current, false); assert.equal(errors, 1);
    cleanup();
    const cancel = renewAudioSource(audio, 'another', changing);
    cancel(); audio.currentTime = 12; audio.dispatchEvent(new Event('loadedmetadata'));
    assert.equal(audio.currentTime, 12); assert.equal(changing.current, false);
});

test('a failed source followed by recovery restores the original listening state', () => {
    const audio = new AudioFixture(), changing = { current: false };
    const dispose = renewAudioSource(audio, 'failed', changing);
    audio.dispatchEvent(new Event('error'));
    dispose();
    const done = renewAudioSource(audio, 'recovered', changing);
    audio.dispatchEvent(new Event('loadedmetadata'));
    assert.deepEqual([audio.currentTime, audio.playbackRate, audio.plays], [42, 1.5, 1]);
    done();
});

test('server lifetime survives clock skew and unusably late responses never schedule a reload loop', async () => {
    for (const skew of [-3600000, 285000, 3600000]) {
        let now = 4000000 + skew, calls = 0;
        const start = now;
        const controller = new PlaybackRenewal(async () => {
            now += ++calls === 1 ? 1000 : 280000;
            return { playbackUrl: 'fixture', issuedAt: 4000000, expiresAt: 4300000 };
        }, () => now);
        assert.equal((await controller.renew())?.expiresAt, start + 300000);
        await controller.renew();
        assert.equal(calls, 1);
        assert.equal(await controller.renew(true), null);
        assert.ok(controller.getSnapshot().error);
    }
});

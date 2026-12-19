export interface PlaybackDescriptor { playbackUrl: string; expiresAt: number; issuedAt?: number }
export interface PlaybackSnapshot { descriptor: PlaybackDescriptor | null; version: number; loading: boolean; error: string | null }
export const PLAYBACK_RENEWAL_LEAD_MS = 30_000;
export class PlaybackAccessError extends Error {
    constructor(public readonly status: 401 | 403 | 404) {
        super(status === 404 ? 'This recording is no longer available.' : 'Sign in again to play this recording.');
    }
}

/** One account/recording per instance; old requests can never publish into a new scope. */
export class PlaybackRenewal {
    private snapshot: PlaybackSnapshot = { descriptor: null, version: 0, loading: false, error: null };
    private listeners = new Set<() => void>();
    private request: { abort: AbortController; promise: Promise<PlaybackDescriptor | null> } | null = null;
    private recovered = new Set<string>();
    private recoveryUsed = false;
    constructor(private fetchDescriptor: (signal: AbortSignal) => Promise<PlaybackDescriptor>, private now = Date.now) {}
    getSnapshot = () => this.snapshot;
    subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
    private publish(patch: Partial<PlaybackSnapshot>) {
        this.snapshot = { ...this.snapshot, ...patch };
        for (const listener of this.listeners) listener();
    }
    renew = (force = false): Promise<PlaybackDescriptor | null> => {
        if (this.request) return this.request.promise;
        const current = this.snapshot.descriptor;
        if (!force && current && current.expiresAt - this.now() > PLAYBACK_RENEWAL_LEAD_MS) return Promise.resolve(current);
        const abort = new AbortController();
        const startedAt = this.now();
        const promise = Promise.resolve().then(() => this.fetchDescriptor(abort.signal)).then(descriptor => {
            if (abort.signal.aborted) return null;
            // Count the entire round trip against the signed lifetime. A fast
            // client clock must not make a fresh URL look about to expire.
            if (descriptor.issuedAt !== undefined) {
                descriptor = { playbackUrl: descriptor.playbackUrl, expiresAt: startedAt + (descriptor.expiresAt - descriptor.issuedAt) };
            }
            if (!descriptor.playbackUrl || !Number.isFinite(descriptor.expiresAt) || descriptor.expiresAt <= this.now() + PLAYBACK_RENEWAL_LEAD_MS) throw new Error('Audio access could not be renewed.');
            this.publish({ descriptor, version: this.snapshot.version + 1, loading: false, error: null });
            return descriptor;
        }).catch(error => {
            if (!abort.signal.aborted) this.publish({ loading: false, error: error instanceof Error ? error.message : 'Audio access could not be renewed.',
                ...(error instanceof PlaybackAccessError ? { descriptor: null, version: this.snapshot.version + 1 } : {}) });
            return null;
        }).finally(() => { if (this.request?.abort === abort) this.request = null; });
        this.request = { abort, promise };
        this.publish({ loading: true, error: null });
        return promise;
    };
    recover = (): Promise<PlaybackDescriptor | null> => {
        const source = this.snapshot.descriptor?.playbackUrl;
        if (!source || this.recoveryUsed || this.recovered.has(source)) {
            this.publish({ error: 'Audio could not be loaded. Try renewing audio access.' });
            return Promise.resolve(null);
        }
        this.recovered.add(source); this.recoveryUsed = true;
        return this.renew(true);
    };
    played = () => { this.recoveryUsed = false; };
    cancel = () => { this.request?.abort.abort(); this.request = null; };
}

export interface PlaybackMedia {
    currentTime: number; duration: number; playbackRate: number; paused: boolean; ended: boolean; src: string;
    load(): void; play(): Promise<void>;
    addEventListener(type: string, listener: EventListener, options?: AddEventListenerOptions): void;
    removeEventListener(type: string, listener: EventListener): void;
}

// The element is reset by load(). A second signed URL after a failed load
// must recover the first snapshot, scoped to this exact media element.
const pendingSource = new WeakMap<PlaybackMedia, { position: number; rate: number; resume: boolean }>();

/** Source changes need an explicit load; preserve listening state through that reset. */
export function renewAudioSource(audio: PlaybackMedia, url: string, changing: { current: boolean }, options: {
    desiredTime?: () => number | null; onReady?: () => void; onPlayBlocked?: () => void; onError?: () => void;
} = {}): () => void {
    const saved = pendingSource.get(audio) ?? {
        position: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
        rate: audio.playbackRate,
        resume: !audio.paused && !audio.ended,
    };
    pendingSource.set(audio, saved);
    let disposed = false;
    changing.current = true;
    const ready: EventListener = () => {
        if (disposed) return;
        audio.removeEventListener('error', failed);
        pendingSource.delete(audio);
        const target = options.desiredTime?.() ?? saved.position;
        audio.currentTime = Number.isFinite(audio.duration) ? Math.min(target, audio.duration) : target;
        audio.playbackRate = saved.rate;
        changing.current = false;
        options.onReady?.();
        if (saved.resume) void audio.play().catch(() => { if (!disposed) options.onPlayBlocked?.(); });
    };
    const failed: EventListener = () => {
        if (disposed) return;
        audio.removeEventListener('loadedmetadata', ready);
        changing.current = false;
        options.onError?.();
    };
    audio.addEventListener('loadedmetadata', ready, { once: true });
    audio.addEventListener('error', failed, { once: true });
    audio.src = url;
    audio.load();
    return () => { disposed = true; changing.current = false; audio.removeEventListener('loadedmetadata', ready); audio.removeEventListener('error', failed); };
}

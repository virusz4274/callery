'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { authFetch } from '@/lib/api-client';
import { PlaybackAccessError, PlaybackRenewal, PLAYBACK_RENEWAL_LEAD_MS, renewAudioSource, type PlaybackDescriptor } from '@/lib/playback-renewal';

export function useRecordingPlayback({ recordingId, ownerId, enabled = true }: { recordingId: string; ownerId?: string; enabled?: boolean }) {
    const active = enabled && Boolean(ownerId);
    const controller = useMemo(() => new PlaybackRenewal(async signal => {
        if (!ownerId) throw new Error('Sign in again to play this recording.');
        const response = await authFetch(`/api/recordings/${encodeURIComponent(recordingId)}/play`, { signal, cache: 'no-store' });
        if (response.status === 401 || response.status === 403 || response.status === 404) throw new PlaybackAccessError(response.status);
        if (!response.ok) throw new Error('Audio access could not be renewed.');
        return await response.json() as PlaybackDescriptor;
    }), [recordingId, ownerId]);
    const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
    const sourceChangingRef = useRef(false);
    const desiredTimeRef = useRef<number | null>(null);
    const [playBlocked, setPlayBlocked] = useState(false);
    useEffect(() => {
        if (active) void controller.renew();
        return () => { controller.cancel(); sourceChangingRef.current = false; desiredTimeRef.current = null; };
    }, [active, controller]);
    useEffect(() => {
        if (!active) return;
        const check = () => { if (document.visibilityState !== 'hidden') void controller.renew(); };
        window.addEventListener('focus', check); document.addEventListener('visibilitychange', check);
        const expiry = state.descriptor?.expiresAt;
        const timeout = expiry ? setTimeout(check, Math.max(0, expiry - Date.now() - PLAYBACK_RENEWAL_LEAD_MS)) : undefined;
        return () => { window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check); if (timeout !== undefined) clearTimeout(timeout); };
    }, [active, controller, state.descriptor]);
    const noteSeek = useCallback((time: number) => {
        if (!active) return false;
        void controller.renew();
        if (!sourceChangingRef.current) return false;
        desiredTimeRef.current = time;
        return true;
    }, [active, controller]);
    return { controller, active, descriptor: active ? state.descriptor : null, version: state.version,
        playbackUrl: active ? state.descriptor?.playbackUrl ?? null : null,
        isLoadingUrl: active && !state.descriptor && !state.error,
        error: active ? state.error : null, renew: controller.renew, sourceChangingRef, desiredTimeRef, noteSeek,
        playBlocked, setPlayBlocked };
}

export function usePlaybackSourceRenewal({ audioRef, playback, onReady }: {
    audioRef: RefObject<HTMLAudioElement | null>; playback: ReturnType<typeof useRecordingPlayback>; onReady?: () => void;
}) {
    const { controller, active, descriptor, version, sourceChangingRef, desiredTimeRef, setPlayBlocked } = playback;
    const onReadyRef = useRef(onReady);
    useEffect(() => { onReadyRef.current = onReady; }, [onReady]);
    const previous = useRef<{ audio: HTMLAudioElement; controller: PlaybackRenewal; version: number } | null>(null);
    useEffect(() => {
        const audio = audioRef.current;
        if (!active || !audio || !descriptor) { previous.current = null; return; }
        const old = previous.current;
        previous.current = { audio, controller, version };
        if (!old || old.audio !== audio || old.controller !== controller) { sourceChangingRef.current = false; return; }
        if (old.version === version) return;
        return renewAudioSource(audio, descriptor.playbackUrl, sourceChangingRef, {
            desiredTime: () => { const time = desiredTimeRef.current; desiredTimeRef.current = null; return time; },
            onReady: () => onReadyRef.current?.(), onPlayBlocked: () => setPlayBlocked(true), onError: () => { void controller.recover(); },
        });
    }, [active, audioRef, controller, descriptor, version, sourceChangingRef, desiredTimeRef, setPlayBlocked]);
    useLayoutEffect(() => {
        const audio = audioRef.current;
        if (!active || !audio || !descriptor) return;
        const check = () => { if (!sourceChangingRef.current) void controller.renew(); };
        const recover = () => { if (!sourceChangingRef.current) void controller.recover(); };
        const played = () => { controller.played(); setPlayBlocked(false); };
        // Stop immediately on terminal authorization loss, before React removes
        // the old controls/source on its next commit.
        const unsubscribe = controller.subscribe(() => { if (!controller.getSnapshot().descriptor) audio.pause(); });
        audio.addEventListener('play', check); audio.addEventListener('seeking', check);
        // An initial <source> failure doesn't bubble. Capture it on mount,
        // before a fast response can fail. renewAudioSource handles its own errors.
        audio.addEventListener('error', recover, true); audio.addEventListener('playing', played);
        return () => { unsubscribe(); audio.removeEventListener('play', check); audio.removeEventListener('seeking', check); audio.removeEventListener('error', recover, true); audio.removeEventListener('playing', played); };
    }, [active, audioRef, controller, descriptor, sourceChangingRef, setPlayBlocked]);
}

'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import useSWR, { useSWRConfig } from 'swr';
import type { Recording } from '@/lib/types';
import { getRecordingDetailsAction, getRecordingStatusAction } from '@/app/actions/recordings';
import { useUser } from '@/lib/auth/client';
import { closeRecordingWorkspace, initializeRecordingWorkspaceNavigation, openRecordingWorkspace, readTranscriptTarget } from '@/lib/recording-workspace-navigation';
import type { TranscriptTarget } from '@/lib/transcript-navigation';
import { recordingContentChanged, recordingNeedsRefresh } from '@/lib/recording-refresh';
import { scheduleWorkspaceReturnFocus } from '@/lib/workspace-return-focus';

class UnavailableRecordingError extends Error {}

export function useRecordingWorkspace(recordings: Recording[] = [], enabled = true) {
  const params = useSearchParams();
  const { mutate: updateCache } = useSWRConfig();
  const { user } = useUser();
  const id = enabled ? params.get('id') : null;
  const [opened, setOpened] = useState<Record<string, Recording>>({});
  const [autoPlayId, setAutoPlayId] = useState<string | null>(null);
  const origin = useRef<{ top: number; left: number; element: HTMLElement | null } | null>(null);
  const scrollRestoration = useRef<ScrollRestoration | null>(null);
  const previousId = useRef<string | null>(null);

  const rememberOrigin = () => {
    origin.current = {
      top: window.scrollY,
      left: window.scrollX,
      element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
    scrollRestoration.current ??= window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';
  };

  useEffect(() => {
    if (!enabled) return;
    const wasOpen = previousId.current !== null;
    previousId.current = id;
    if (id) {
      scrollRestoration.current ??= window.history.scrollRestoration;
      window.history.scrollRestoration = 'manual';
      initializeRecordingWorkspaceNavigation(id);
      return;
    }
    if (!wasOpen) return;
    const saved = origin.current;
    const restoreScrollMode = () => {
      if (scrollRestoration.current) {
        window.history.scrollRestoration = scrollRestoration.current;
        scrollRestoration.current = null;
      }
    };
    const cancel = scheduleWorkspaceReturnFocus(saved?.element || null, () => {
      setAutoPlayId(null);
      if (saved) window.scrollTo({ top: saved.top, left: saved.left, behavior: 'instant' });
      restoreScrollMode();
    });
    return () => { cancel(); restoreScrollMode(); };
  }, [id, enabled]);

  useEffect(() => () => {
    if (scrollRestoration.current) window.history.scrollRestoration = scrollRestoration.current;
  }, []);
  const listed = recordings.find(recording => recording.id === id);
  const ownerKey = (recordingId: string) => `${user?.id}:${recordingId}`;
  const cached = id && user ? opened[ownerKey(id)] : undefined;
  const seed = cached && (!listed || cached.updatedAt > listed.updatedAt) ? cached : listed;
  const { data, error, isLoading, mutate } = useSWR(
    id && user ? ['recording-details', user.id, id] : null,
    async () => {
      const result = await getRecordingDetailsAction(id!);
      if ('error' in result) {
        if (result.unavailable) throw new UnavailableRecordingError(result.error);
        throw new Error(result.error);
      }
      return result.recording as Recording;
    },
    { shouldRetryOnError: false, fallbackData: seed, revalidateOnMount: true, dedupingInterval: 0 },
  );
  const detail = !seed || data && data.updatedAt >= seed.updatedAt ? data : { ...data, ...seed,
    fullTranscript: seed.fullTranscript ?? data?.fullTranscript,
    transcriptRevision: seed.fullTranscript ? seed.transcriptRevision : data?.transcriptRevision ?? seed.transcriptRevision };
  const { data: status } = useSWR(id && user && recordingNeedsRefresh(data) ? ['recording-status', user.id, id] : null,
    () => getRecordingStatusAction(id!), {
      refreshInterval: 3000,
      onSuccess: next => {
        if (!data || next.updatedAt < data.updatedAt) return;
        if (recordingContentChanged(data, next)) void mutate();
        else if (!recordingNeedsRefresh(next)) {
          void mutate(current => current && next.updatedAt >= current.updatedAt
            ? { ...current, ...next, transcriptRevision: current.transcriptRevision } : current, { revalidate: false });
        }
      },
    });
  const recording = status && detail && status.updatedAt >= detail.updatedAt ? { ...detail, ...status, transcriptRevision: detail.transcriptRevision } : detail;

  return {
    id,
    initialTarget: readTranscriptTarget(params),
    autoPlay: Boolean(id && user && autoPlayId === ownerKey(id)),
    recording: error instanceof UnavailableRecordingError || recording?.id !== id ? undefined : recording,
    error,
    isLoading,
    retry: () => mutate(),
    open: (recording: Recording, play = false, target?: TranscriptTarget) => {
      rememberOrigin();
      setAutoPlayId(play ? ownerKey(recording.id) : null);
      setOpened(current => ({ ...current, [ownerKey(recording.id)]: recording }));
      openRecordingWorkspace(recording.id, target);
    },
    openId: (recordingId: string) => { rememberOrigin(); openRecordingWorkspace(recordingId); },
    close: () => { if (id) closeRecordingWorkspace(id); },
    update: async (recording: Recording) => {
      setOpened(current => ({ ...current, [ownerKey(recording.id)]: recording }));
      // A bound SWR mutator follows the current route even when this save
      // started on a different recording. Always target the submitted ID.
      if (user) await updateCache<Recording>(['recording-details', user.id, recording.id],
        current => current && current.updatedAt > recording.updatedAt ? current : recording, { revalidate: false });
    },
  };
}

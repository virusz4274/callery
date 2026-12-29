'use client';

import { useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import useSWRInfinite from 'swr/infinite';
import { authFetchJson } from '@/lib/api-client';
import { MAX_BATCH_PROGRESS_IDS, type BatchProgress, type BatchResponse, type TranscriptionWorkspace, type WaitingRecording } from '@/lib/transcription/batch-types';
import { useUser } from '@/lib/auth/client';

export type { BatchResponse as TranscriptionBatch, WaitingRecording as WaitingTranscriptionRecording } from '@/lib/transcription/batch-types';

export type BatchMutation = {
    action: 'edit' | 'remove' | 'start' | 'pause' | 'resume' | 'retry' | 'exclude_deleted' | 'adopt_policy';
    recordingIds?: string[];
    name?: string;
    provider?: string;
    reviewedMultiplier?: number;
    forLongRecordings?: boolean;
    model?: string;
    acknowledgeProviderOutcome?: boolean;
};

type WorkspacePage = TranscriptionWorkspace & { requestedAt: number };
type Sample = { batch: BatchProgress; requestedAt: number };
const PROGRESS_INTERVAL = 5000;

function fullWorkspacePage(url: string): Promise<WorkspacePage> {
    const requestedAt = performance.now();
    return authFetchJson<TranscriptionWorkspace>(url).then(page => ({ ...page, requestedAt }));
}

async function fetchProgress([, , ids]: readonly [string, string, string[]]): Promise<Sample[]> {
    const samples: Sample[] = [];
    for (let offset = 0; offset < ids.length; offset += MAX_BATCH_PROGRESS_IDS) {
        const params = new URLSearchParams();
        for (const id of ids.slice(offset, offset + MAX_BATCH_PROGRESS_IDS)) params.append('batch', id);
        const requestedAt = performance.now();
        const { batches } = await authFetchJson<{ batches: BatchProgress[] }>(`/api/transcription/workspace/progress?${params}`);
        for (const batch of batches) samples.push({ batch, requestedAt });
    }
    return samples;
}

function applyProgress(batch: BatchResponse, sample: Sample | undefined, requestedAt: number): BatchResponse {
    // A slow poll can finish after the workspace refresh or a batch mutation.
    if (!sample || sample.requestedAt < requestedAt || sample.batch.updatedAt < batch.updatedAt) return batch;
    const { recordings, ...progress } = sample.batch;
    const byId = new Map(recordings.map(recording => [recording.id, recording]));
    return {
        ...batch, ...progress, error: progress.error,
        recordings: batch.recordings.flatMap(recording => {
            const next = byId.get(recording.id);
            return next ? [{ ...recording, status: next.status, jobState: next.jobState, error: next.error,
                processingStatus: next.processingStatus, processingProgress: next.processingProgress }] : [];
        }),
    };
}

export function useTranscriptionWorkspace(enabled: boolean) {
    const { user } = useUser();
    const owner = enabled ? user?.id : undefined;
    // Keep transient status separate from the cached cursor pages so fetching
    // another page cannot replace an updated batch with its older snapshot.
    const [progress, setProgress] = useState<{ owner: string; samples: Map<string, Sample> }>();
    const result = useSWRInfinite<WorkspacePage>(
        (index, previous: WorkspacePage | null) => {
            if (!owner) return null;
            if (index === 0) return ['transcription-workspace', owner, '/api/transcription/workspace'] as const;
            if (!previous?.waitingNextCursor && !previous?.batchesNextCursor) return null;
            const params = new URLSearchParams();
            params.set('waitingAfter', previous.waitingNextCursor || 'end');
            params.set('batchesAfter', previous.batchesNextCursor || 'end');
            return ['transcription-workspace', owner, `/api/transcription/workspace?${params}`] as const;
        },
        ([, , url]: readonly [string, string, string]) => fullWorkspacePage(url),
        { revalidateOnMount: true, revalidateOnFocus: false, revalidateOnReconnect: false, revalidateFirstPage: false },
    );
    const { mutate } = result;
    useEffect(() => {
        if (!owner) return;
        let lastRefresh = performance.now();
        function refresh() {
            const now = performance.now();
            if (document.visibilityState !== 'visible' || now - lastRefresh < PROGRESS_INTERVAL) return;
            lastRefresh = now;
            void mutate().catch(() => undefined);
        }
        window.addEventListener('focus', refresh);
        window.addEventListener('online', refresh);
        document.addEventListener('visibilitychange', refresh);
        return () => {
            window.removeEventListener('focus', refresh);
            window.removeEventListener('online', refresh);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [mutate, owner]);

    const { waiting, batches, activeIds } = useMemo(() => {
        const wait = new Map<string, WaitingRecording>();
        const saved = new Map<string, BatchResponse>();
        const samples = progress?.owner === owner ? progress?.samples : undefined;
        for (const page of result.data ?? []) {
            for (const recording of page.waiting) if (!wait.has(recording.id)) wait.set(recording.id, recording);
            for (const batch of page.batches) if (!saved.has(batch.id)) saved.set(batch.id, applyProgress(batch, samples?.get(batch.id), page.requestedAt));
        }
        const batches = [...saved.values()];
        const activeIds = batches.filter(batch => batch.status === 'running' || batch.recordings.some(recording => recording.jobState === 'running' || recording.jobState === 'submitted')).map(batch => batch.id).sort();
        return { waiting: [...wait.values()], batches, activeIds };
    }, [result.data, owner, progress]);

    function saveProgress(samples: Sample[]) {
        if (!owner || !samples.length) return;
        setProgress(current => {
            const next = current?.owner === owner ? new Map(current.samples) : new Map<string, Sample>();
            for (const sample of samples) {
                const previous = next.get(sample.batch.id);
                if (!previous || (sample.requestedAt >= previous.requestedAt && sample.batch.updatedAt >= previous.batch.updatedAt)) next.set(sample.batch.id, sample);
            }
            return { owner, samples: next };
        });
    }
    const progressRequest = useSWR(
        owner && activeIds.length ? ['transcription-workspace-progress', owner, activeIds] as const : null,
        fetchProgress,
        { refreshInterval: PROGRESS_INTERVAL, onSuccess: saveProgress },
    );
    const lastPage = result.data?.at(-1);

    function applyBatchUpdate(batch: BatchResponse) {
        const current = batches.find(item => item.id === batch.id);
        if (!current || current.name !== batch.name || current.provider !== batch.provider || current.model !== batch.model
            || current.recordingIds.length !== batch.recordingIds.length || current.recordingIds.some((id, index) => id !== batch.recordingIds[index])) {
            // The draft could have changed in another tab before this action.
            return mutate();
        }
        saveProgress([{ batch, requestedAt: performance.now() }]);
    }

    return {
        ...result,
        error: result.error || progressRequest.error,
        waiting,
        batches,
        applyBatchUpdate,
        refresh: () => Promise.all([mutate(), progressRequest.mutate()]),
        providers: result.data?.[0]?.providers ?? [],
        waitingTotal: result.data?.[0]?.waitingTotal ?? waiting.length,
        batchesTotal: result.data?.[0]?.batchesTotal ?? batches.length,
        hasMore: Boolean(lastPage?.waitingNextCursor || lastPage?.batchesNextCursor),
        loadMore: () => result.setSize(result.size + 1),
    };
}

export function mutateTranscriptionBatch(id: string, mutation: BatchMutation) {
    return authFetchJson<{ batch?: BatchResponse }>(`/api/transcription/batches/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mutation),
    });
}

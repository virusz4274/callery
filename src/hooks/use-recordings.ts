'use client';

import useSWR from 'swr';
import type { RecordingResponse } from '@/lib/db/types';
import { getRecordingsAction, getRecordingStatusesAction, deleteRecordingAction, updateRecordingAction, GetRecordingsOptions } from '@/app/actions/recordings';
import { useUser } from '@/lib/auth/client';
import { recordingNeedsRefresh } from '@/lib/recording-refresh';

interface UseRecordingsResult {
    data: RecordingResponse[] | null;
    isLoading: boolean;
    error: Error | null;
    refetch: () => Promise<void>;
    totalCount: number;
}

/**
 * Hook to fetch recordings for the current user.
 * Uses Server Actions with SWR for caching and revalidation.
 */
export function useRecordings(
    options?: GetRecordingsOptions
): UseRecordingsResult {
    // Unique key for SWR cache based on options
    const { user } = useUser();
    const key = user ? ['recordings', user.id, options] as const : null;

    const { data: responseData, error, isLoading, mutate } = useSWR(key, async ([, , opts]: readonly [string, string, GetRecordingsOptions | undefined]) => {
        const response = await getRecordingsAction(opts);

        if (response.error) {
            throw new Error(response.error);
        }

        return response;
    }, {
        // SWR Configuration
        revalidateOnFocus: true,
        dedupingInterval: 5000,
    });
    const activeIds = responseData?.recordings?.filter(recordingNeedsRefresh).map(recording => recording.id).sort() ?? [];
    useSWR(user && activeIds.length ? ['recording-list-status', user.id, activeIds] as const : null,
        ([, , ids]) => getRecordingStatusesAction(ids), {
            refreshInterval: 5000,
            onSuccess: statuses => {
                const byId = new Map(statuses.map(status => [status.id, status]));
                const missing = new Set(activeIds.filter(id => !byId.has(id)));
                const membershipChanged = missing.size > 0 || (options?.needsTranscription || options?.search) &&
                    statuses.some(status => status.transcriptionStatus === 'completed');
                void mutate(current => current?.recordings ? {
                    ...current,
                    recordings: current.recordings.filter(recording => !missing.has(recording.id)).map(recording => {
                        const status = byId.get(recording.id);
                        return status && status.updatedAt >= recording.updatedAt ? { ...recording, ...status } : recording;
                    }),
                } : current, { revalidate: Boolean(membershipChanged) });
            },
        });

    return {
        data: user ? responseData?.recordings || null : null,
        isLoading,
        error: error || null,
        refetch: async () => { await mutate(); },
        totalCount: user ? responseData?.totalCount || 0 : 0,
    };
}

/**
 * Delete a recording.
 */
export async function deleteRecordingApi(recordingId: string): Promise<{ success: boolean; error?: string }> {
    return deleteRecordingAction(recordingId);
}

/**
 * Update a recording.
 */
export async function updateRecordingApi(
    recordingId: string,
    data: { isStarred?: boolean; isArchived?: boolean; tags?: string[]; expectedTags?: string[] }
): Promise<{ success: boolean; error?: string }> {
    return updateRecordingAction(recordingId, data);
}

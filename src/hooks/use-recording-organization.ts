'use client';

import { useState } from 'react';
import { useSWRConfig } from 'swr';
import { updateRecordingAction } from '@/app/actions/recordings';
import { useUser } from '@/lib/auth/client';
import { useUserProfile } from './use-user-profile';
import { useTeamPolicy } from './use-team-policy';
import { useToast } from '@/components/toast-provider';
import type { Recording } from '@/lib/types';
import { ownedFileFolderKeys } from '@/lib/contact-cache-keys';
import { invalidateSemanticResult } from '@/lib/search/cache';

export function useRecordingOrganization(recording: Recording, onUpdated?: (recording: Recording) => void | Promise<void>) {
    const { user } = useUser();
    const { userProfile } = useUserProfile(user);
    const team = useTeamPolicy();
    const { mutate, cache } = useSWRConfig();
    const { toast } = useToast();
    const [pending, setPending] = useState(false);
    const canEdit = Boolean(user && (recording.authSubject === user.id || (team?.enabled && userProfile?.role === 'admin')));
    const update = async (patch: { isStarred?: boolean; isArchived?: boolean; tags?: string[]; expectedTags?: string[] }) => {
        if (!canEdit || !user || pending) return false;
        setPending(true);
        try {
            const result = await updateRecordingAction(recording.id, patch, user.id);
            if (!result.success || !result.recording) throw new Error(result.error || 'The recording could not be updated.');
            if (result.searchPending) toast({ title: 'Recording saved', description: 'Search filters will update after synchronization.', status: 'warning' });
            await Promise.allSettled([
                Promise.resolve().then(() => onUpdated?.(result.recording!)),
                mutate(key => Array.isArray(key) && key[1] === user.id && key[0] === 'semantic-search', invalidateSemanticResult, { revalidate: false }),
                mutate(key => Array.isArray(key) && key[1] === user.id && ['recordings', 'recording-details', 'filesystem'].includes(String(key[0]))),
                ...ownedFileFolderKeys(cache, user.id).map(key => mutate(key)),
            ]);
            return true;
        } catch (error) { toast({ title: 'Recording not updated', description: error instanceof Error ? error.message : 'Try again.', status: 'danger' }); return false; }
        finally { setPending(false); }
    };
    return { canEdit, pending, update };
}

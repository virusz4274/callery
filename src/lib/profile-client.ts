'use client';

import { authFetchJson } from './api-client';
import type { UpdateProfileBody } from './schemas';
import type { User } from './types';

export const userProfileKey = (subject: string) => ['user-profile', subject] as const;

/** A successful write invalidates only its owner's cached profile. */
export async function saveUserProfile(
    subject: string,
    patch: UpdateProfileBody,
    revalidate: (key: ReturnType<typeof userProfileKey>, update?: (current?: User) => User | undefined) => Promise<unknown>,
) {
    if (!subject) throw new Error('Sign in before saving settings.');
    const body = JSON.stringify(patch);
    await authFetchJson<{ success: true }>('/api/user/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body,
    });
    // The next processing edit is diffed against this cache. Apply exactly the
    // fields sent over the wire even if the subsequent profile read fails.
    const accepted = (JSON.parse(body) as UpdateProfileBody).transcriptionSettings;
    await revalidate(userProfileKey(subject), accepted ? current => current && ({
        ...current,
        transcriptionSettings: { ...current.transcriptionSettings, ...accepted },
    }) : undefined).catch(() => undefined);
}

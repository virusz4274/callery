'use server';

import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { getSearchIndexingStatus, startSearchIndexing } from '@/lib/integrations/search-indexing';
import type { SearchIndexingScope } from '@/lib/search/types';

export async function getSearchIndexingStatusAction(scope: SearchIndexingScope = {}, expectedOwner?: string) {
    const owner = await getAuthSubjectFromSession();
    if (!owner) return { success: false as const, error: 'Sign in to manage search indexing.' };
    if (owner !== expectedOwner) return { success: false as const, error: 'The signed-in account changed. Refresh before managing indexing.' };
    return getSearchIndexingStatus(owner, scope);
}

export async function startSearchIndexingAction(scope: SearchIndexingScope = {}, expectedOwner?: string, approvedMaximum?: number) {
    const owner = await getAuthSubjectFromSession();
    if (!owner) return { success: false as const, error: 'Sign in to index saved transcripts.' };
    if (owner !== expectedOwner) return { success: false as const, error: 'The signed-in account changed. Refresh before starting indexing.' };
    return startSearchIndexing(owner, scope, approvedMaximum);
}

import type { SearchResponse } from '@/app/actions/search-actions';
import type { RecordingResponse } from '@/lib/db/types';

/** Invalidate excerpts locally without submitting a potentially paid query. */
export function invalidateSemanticResult(value: SearchResponse | undefined): SearchResponse | undefined {
    return value ? { ...value, results: [], matches: {}, totalCount: 0, hasMore: false, invalidated: true } : value;
}
export function recordingSearchChanged(previous: RecordingResponse | undefined, next: RecordingResponse): boolean {
    return !previous || previous.transcriptRevision !== next.transcriptRevision || previous.isArchived !== next.isArchived ||
        previous.isStarred !== next.isStarred || JSON.stringify(previous.tags) !== JSON.stringify(next.tags);
}

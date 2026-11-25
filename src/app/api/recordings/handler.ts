import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth-utils';
import { getRecordingsForApi, getRecordingsForList, countRecordingsByUser } from '@/lib/db/recordings';
import { searchRecordingsByAtlas, isAtlasUnavailableError } from '@/lib/db/search';
import { toRecordingListResponse, toRecordingResponse } from '@/lib/db/converters';
import { OrganizationFilterSchema } from '@/lib/recording-metadata';

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
    const parsed = parseInt(value || '', 10);
    if (isNaN(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
}


/**
 * GET /api/recordings
 *
 * Fetch recordings for the authenticated user, newest first by default.
 * Query params:
 * - limit: number (default 20, max 100)
 * - view=summary: list metadata without full transcripts
 * - page: number, 1-based (default 1)
 * - includeArchived: boolean (default false)
 * - needsTranscription: boolean (default false), excludes completed transcripts
 * - contactName: exact contact name, or 'Unknown' for unlinked recordings
 * - sortBy: 'date' | 'duration'
 * - sortOrder: 'asc' | 'desc'
 * - startDate / endDate: ISO date bounds (bare YYYY-MM-DD covers the full day)
 * - search: keyword search across contact, phone, file, summary,
 *   tags, and transcript. Served by Atlas Search when available, with a
 *   regex fallback for self-hosted MongoDB or a missing search index.
 */
export function createGetRecordingsHandler(dependencies: {
    getUserFromRequest: typeof getUserFromRequest;
    getRecordingsForApi: typeof getRecordingsForApi;
    getRecordingsForList?: typeof getRecordingsForList;
    countRecordingsByUser: typeof countRecordingsByUser;
    searchRecordingsByAtlas: typeof searchRecordingsByAtlas;
} = {
    getUserFromRequest,
    getRecordingsForApi,
    getRecordingsForList,
    countRecordingsByUser,
    searchRecordingsByAtlas,
}) {
    return async function GET(request: NextRequest) {
        const authSubject = await dependencies.getUserFromRequest(request);

        if (!authSubject) {
            return NextResponse.json(
                { error: 'Unauthorized' },
                { status: 401 }
            );
        }

        try {
            const { searchParams } = new URL(request.url);
            const summary = searchParams.get('view') === 'summary';
            const limit = clampInt(searchParams.get('limit'), 20, 1, 100);
            const includeArchived = searchParams.get('includeArchived') === 'true';
            const organization = OrganizationFilterSchema.safeParse({ archiveState: searchParams.get('archiveState') || undefined,
                isStarred: searchParams.has('isStarred') ? searchParams.get('isStarred') === 'true' ? true : searchParams.get('isStarred') === 'false' ? false : searchParams.get('isStarred') : undefined,
                tags: searchParams.has('tags') ? searchParams.getAll('tags') : undefined });
            if (!organization.success) return NextResponse.json({ error: 'Invalid organization filters' }, { status: 400 });
            const needsTranscription = searchParams.get('needsTranscription') === 'true';
            const contactId = searchParams.get('contactId') || undefined;
            const contactName = searchParams.get('contactName') || undefined;

            const sortBy = (searchParams.get('sortBy') as 'date' | 'duration') || undefined;
            const sortOrder = (searchParams.get('sortOrder') as 'asc' | 'desc') || undefined;
            const startDate = searchParams.get('startDate') || undefined;
            const endDate = searchParams.get('endDate') || undefined;
            const search = searchParams.get('search') || undefined;

            // Cap page so the database offset remains bounded.
            const page = clampInt(searchParams.get('page'), 1, 1, 100000);
            const skip = (page - 1) * limit;

            const options = {
                ...organization.data,
                limit,
                skip,
                includeArchived,
                needsTranscription,
                contactId,
                contactName,
                sortBy,
                sortOrder,
                startDate,
                endDate,
                search,
            };

            // Keyword search path: Atlas Search first, regex fallback.
            // Phone-like queries skip Atlas (phoneNumber is not in the text
            // index) and go straight to the exact regex path.
            const trimmedSearch = search?.trim();
            const isPhoneLike = !!trimmedSearch && /^[+\d][\d\s\-().]*$/.test(trimmedSearch);
            if (trimmedSearch && !isPhoneLike) {
                try {
                    const { results, totalCount } = await dependencies.searchRecordingsByAtlas(trimmedSearch, authSubject, options, summary);
                    if (totalCount > 0) {
                        return NextResponse.json({
                            recordings: summary ? results.map(toRecordingListResponse) : results.map(rec => toRecordingResponse(rec)),
                            totalCount,
                            page,
                            limit,
                            totalPages: Math.ceil(totalCount / limit),
                            searchMode: 'atlas' as const,
                        });
                    }
                    // Atlas found nothing: fall through to regex so exact
                    // substrings (e.g. partial file names the analyzer splits)
                    // still match.
                } catch (error) {
                    if (!isAtlasUnavailableError(error)) throw error;
                    // Atlas unavailable (self-hosted / missing index): regex path below.
                }
            }

            const list = summary ? dependencies.getRecordingsForList ?? getRecordingsForList : dependencies.getRecordingsForApi;
            const [recordings, totalCount] = await Promise.all([
                list(authSubject, options),
                dependencies.countRecordingsByUser(authSubject, {
                    ...organization.data,
                    includeArchived,
                    needsTranscription,
                    contactId,
                    contactName,
                    startDate,
                    endDate,
                    search,
                }),
            ]);

            return NextResponse.json({
                recordings,
                totalCount,
                page,
                limit,
                totalPages: Math.ceil(totalCount / limit),
                ...(search?.trim() ? { searchMode: 'regex' as const } : {}),
            });
        } catch (error) {
            console.error('Error fetching recordings:', error);
            return NextResponse.json(
                { error: 'Failed to fetch recordings' },
                { status: 500 }
            );
        }
    };
}

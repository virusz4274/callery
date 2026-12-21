import { z } from 'zod';
import { buildRecordingsQuery } from '@/lib/db/recordings/query-utils';
import type { Recording } from '@/lib/db/types';
import { ApiError } from '@/lib/integrations/contracts';
import { integrationDb } from '@/lib/integrations/database';
import { recordingAppUrl } from '@/lib/integrations/recording-links';
import { requireScope, type ApiActor } from '@/lib/integrations/tokens';
import { Collections } from '@/lib/mongodb';
import { OrganizationFilterSchema } from '@/lib/recording-metadata';
import { currentSummary } from '@/lib/transcript-content';

export const CallSummariesSchema = OrganizationFilterSchema.extend({
    contactId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    startDate: z.iso.date().optional(), endDate: z.iso.date().optional(),
    page: z.number().int().min(1).max(100_000).default(1),
    limit: z.number().int().min(1).max(10).default(5),
}).strict().refine(input => !input.startDate || !input.endDate || input.startDate <= input.endDate,
    { message: 'The start date must precede the end date.', path: ['startDate'] });

const SUMMARY_CHARACTERS = 1600;
type SummaryRow = Pick<Recording, '_id' | 'recordedAt' | 'contactName' | 'summary' | 'derivedContentStale'> & {
    transcriptAvailable: boolean;
};

/** Page through calls, including those without a usable summary, so gaps are visible. */
export async function getCallSummaries(actor: ApiActor, raw: unknown) {
    requireScope(actor, 'recordings:read');
    const input = CallSummariesSchema.safeParse(raw);
    if (!input.success) throw new ApiError(400, 'invalid_query', 'Use valid contact, date and page filters.');
    const { page, limit } = input.data;
    const query = buildRecordingsQuery(actor.principal.owner, input.data);
    const db = await integrationDb();
    // Fetch one extra character and one extra call to detect truncation and pagination.
    const rows = await db.collection<Recording>(Collections.RECORDINGS).find<SummaryRow>(query, { projection: {
        recordedAt: 1, contactName: 1, 'derivedContentStale.summary': 1,
        summary: { $substrCP: [{ $trim: { input: { $ifNull: ['$summary', ''] } } }, 0, SUMMARY_CHARACTERS + 1] },
        transcriptAvailable: { $cond: [{ $isArray: '$fullTranscript' }, { $gt: [{ $size: '$fullTranscript' }, 0] }, false] },
    } }).sort({ recordedAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1).toArray();
    const recordings = rows.slice(0, limit).map(row => {
        const id = row._id.toHexString();
        const characters = Array.from(currentSummary(row) || '');
        return {
            id, url: recordingAppUrl(id), recordedAt: row.recordedAt.toISOString(), contactName: row.contactName,
            summary: characters.slice(0, SUMMARY_CHARACTERS).join('') || null,
            summaryStatus: row.derivedContentStale?.summary ? 'stale' : characters.length ? 'available' : 'missing',
            summaryTruncated: characters.length > SUMMARY_CHARACTERS, transcriptAvailable: row.transcriptAvailable,
        };
    });
    return { recordings, page, limit, hasMore: rows.length > limit };
}

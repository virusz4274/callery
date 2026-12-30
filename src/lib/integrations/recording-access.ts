import { z } from 'zod';
import type { Recording } from '@/lib/db/types';
import { SearchModeChangedError, type SemanticSearchMatch } from '@/lib/search/types';
import { retrieveRecordings } from '@/lib/search/retrieval';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { ApiError } from './contracts';
import { apiRecording, recordingResponse } from './recordings';
import { recordingAppUrl } from './recording-links';
import { requireScope, type ApiActor } from './tokens';
import { OrganizationFilterSchema } from '@/lib/recording-metadata';
import { currentSummary, speakerLabel } from '@/lib/transcript-content';
import { recordCompanyArchiveAccess } from '@/lib/company-archive-audit';

export const RecordingSearchSchema = OrganizationFilterSchema.extend({
    query: z.string().trim().min(1).max(2000),
    expectedMode: z.enum(['vector', 'fallback']).optional(),
    page: z.number().int().min(1).max(100_000).default(1),
    pageSize: z.number().int().min(1).max(50).default(10),
    contactId: z.string().regex(/^[a-f\d]{24}$/i).optional(),
    startDate: z.union([z.iso.date(), z.iso.datetime()]).optional(),
    endDate: z.union([z.iso.date(), z.iso.datetime()]).optional(),
}).strict().refine(input => !input.startDate || !input.endDate || Date.parse(input.startDate) <=
    Date.parse(input.endDate.length === 10 ? input.endDate + 'T23:59:59.999Z' : input.endDate),
    { message: 'The start date must precede the end date.', path: ['startDate'] });

export const TranscriptPageSchema = z.object({
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    revision: z.string().min(1).max(128).optional(),
}).strict();
export const TranscriptContextSchema = z.object({
    segmentIndex: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative().optional(),
    revision: TranscriptPageSchema.shape.revision,
}).strict();
const CursorSchema = z.object({ revision: z.string().min(1).max(128), segment: z.number().int().nonnegative(), offset: z.number().int().nonnegative() }).strict();
export const MAX_TRANSCRIPT_CHARACTERS = 16_000;
const CONTEXT_CHARACTERS = 8_000;
const CONTEXT_NEIGHBORS = 3;

// Reader revisions include label edits. Paid indexes depend only on transcript content.
function readerRevision(content: string, version = 0) {
    return content && version ? `${content}.${version}` : content;
}

export function evidenceResponse(id: string, match: SemanticSearchMatch, version?: number) {
    match = { ...match, transcriptRevision: readerRevision(match.transcriptRevision, version) };
    return { text: match.text, segmentIndex: match.segmentIndex, transcriptRevision: match.transcriptRevision,
        ...(match.sources ? { sources: match.sources } : {}),
        ...(match.offset !== undefined ? { offset: match.offset } : {}),
        ...(match.start !== undefined ? { start: match.start } : {}), ...(match.end !== undefined ? { end: match.end } : {}),
        url: recordingAppUrl(id, match) };
}

/** Search remains personal even if the key has additional company permissions. */
export async function searchAccessibleRecordings(actor: ApiActor, raw: unknown) {
    requireScope(actor, 'recordings:read');
    const parsed = RecordingSearchSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError(400, 'invalid_query', 'Enter a query of 1–2000 characters and valid contact/date/page filters.');
    const result = await retrieveRecordings(actor.principal.owner, parsed.data).catch(error => {
        if (error instanceof SearchModeChangedError) throw new ApiError(409, 'search_mode_changed', error.message);
        throw error;
    });
    return { recordings: result.results.map(recording => ({ ...recordingResponse(recording), summary: currentSummary(recording) ?? null,
        matches: (result.matches[recording._id.toString()] || []).map(match => evidenceResponse(recording._id.toString(), match, recording.transcriptEdit?.version)) })),
        page: parsed.data.page, pageSize: parsed.data.pageSize, totalCount: result.totalCount, hasMore: result.hasMore,
        mode: result.mode, coverage: result.coverage,
        ...(result.resultLimit !== undefined ? { resultLimit: result.resultLimit } : {}),
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}) };
}

function transcriptReader(recording: Recording) {
    const segments = recording.fullTranscript || [];
    const recordingId = recording._id.toString();
    const speakers = Array.from(new Set(segments.map(segment => segment.speakerId).filter(Boolean)));
    const revision = readerRevision(transcriptRevision(segments), recording.transcriptEdit?.version);
    return { recordingId, segments, revision, readSegment(segmentIndex: number, from: number, to: number) {
        const source = segments[segmentIndex];
        return { segmentIndex, from, to, text: source.text.slice(from, to), speakerId: source.speakerId,
            speakerLabel: speakerLabel(source.speakerId, speakers, recording.speakerNames),
            ...(source.start !== undefined ? { start: source.start } : {}), ...(source.end !== undefined ? { end: source.end } : {}),
            url: recordingAppUrl(recordingId, { segmentIndex, start: source.start, transcriptRevision: revision }) };
    } };
}

function splitsSurrogatePair(text: string, offset: number) {
    const before = text.charCodeAt(offset - 1), after = text.charCodeAt(offset);
    return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Bound both segment count and text. A large segment is continued by cursor. */
export function transcriptPage(recording: Recording, raw: unknown) {
    const parsed = TranscriptPageSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError(400, 'invalid_query', 'Use a valid transcript cursor, revision, and limit of 1–100.');
    const { cursor, limit } = parsed.data;
    const { recordingId, segments, revision, readSegment } = transcriptReader(recording);
    let segment = 0, offset = 0;
    if (cursor) {
        try {
            const decoded = CursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
            if (decoded.revision !== revision) throw new ApiError(409, 'transcript_changed', 'The transcript changed. Start again without a cursor.');
            segment = decoded.segment; offset = decoded.offset;
        } catch (error) {
            if (error instanceof ApiError) throw error;
            throw new ApiError(400, 'invalid_cursor', 'The transcript cursor is invalid.');
        }
    }
    if (parsed.data.revision && parsed.data.revision !== revision) throw new ApiError(409, 'transcript_changed', 'The transcript changed. Refresh this recording.');
    if (segment > segments.length || (offset && (!segments[segment] || offset > segments[segment].text.length))) throw new ApiError(400, 'invalid_cursor', 'The transcript cursor is out of range.');
    const rows = []; let remaining = MAX_TRANSCRIPT_CHARACTERS;
    while (segment < segments.length && rows.length < limit && remaining > 0) {
        const source = segments[segment];
        let end = Math.min(source.text.length, offset + remaining);
        // Do not split a UTF-16 surrogate pair at a page boundary.
        if (end < source.text.length && end > offset && /[\uD800-\uDBFF]/.test(source.text[end - 1])) end--;
        if (end === offset && source.text.length > offset) break;
        rows.push(readSegment(segment, offset, end));
        remaining -= end - offset;
        if (end < source.text.length) offset = end;
        else { segment++; offset = 0; }
    }
    return { recordingId, url: recordingAppUrl(recordingId), revision,
        transcriptionStatus: recording.transcriptionStatus, speakerNames: recording.speakerNames ?? {}, derivedContentStale: recording.derivedContentStale ?? {}, totalSegments: segments.length, segments: rows,
        nextCursor: segment < segments.length ? Buffer.from(JSON.stringify({ revision, segment, offset })).toString('base64url') : null };
}

export async function readAccessibleTranscript(actor: ApiActor, id: string, raw: unknown) {
    const recording = await apiRecording(actor, id, 'read');
    const page = transcriptPage(recording, raw);
    await recordCompanyArchiveAccess(actor.user, recording.authSubject, 'COMPANY_RECORDING_VIEW', id, { channel: 'integration', view: 'transcript' });
    return page;
}

export function transcriptContext(recording: Recording, raw: unknown) {
    const parsed = TranscriptContextSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError(400, 'invalid_query', 'Use a nonnegative transcript segment index and optional character offset and revision.');
    const { segmentIndex, offset = 0 } = parsed.data;
    const { recordingId, segments, revision, readSegment } = transcriptReader(recording);
    if (parsed.data.revision && parsed.data.revision !== revision) throw new ApiError(409, 'transcript_changed', 'The transcript changed. Search again for the current passage.');
    const anchor = segments[segmentIndex];
    if (!anchor || offset > anchor.text.length) throw new ApiError(400, 'invalid_transcript_target', 'The transcript segment or character offset is out of range.');

    // Take the requested passage first, then use the remaining space for its closest neighbors.
    const anchorStart = Math.max(0, Math.min(offset - CONTEXT_CHARACTERS / 2, anchor.text.length - CONTEXT_CHARACTERS));
    const neighbors = Array.from({ length: CONTEXT_NEIGHBORS }, (_, i) => [segmentIndex - i - 1, segmentIndex + i + 1])
        .flat().filter(index => index >= 0 && index < segments.length);
    const rows = [];
    let remaining = CONTEXT_CHARACTERS, truncated = false;
    let neighborCharacters = neighbors.reduce((total, index) => total + segments[index].text.length, 0);
    for (const [position, index] of [segmentIndex, ...neighbors].entries()) {
        const { text } = segments[index];
        let budget = remaining;
        if (position > 0) {
            neighborCharacters -= text.length;
            const equalShare = Math.floor(remaining / (neighbors.length - position + 1));
            budget = Math.max(equalShare, remaining - neighborCharacters);
        }
        let from = index === segmentIndex ? anchorStart : index < segmentIndex ? Math.max(0, text.length - budget) : 0;
        let to = Math.min(text.length, from + budget);
        if (splitsSurrogatePair(text, from)) from++;
        if (splitsSurrogatePair(text, to)) to--;
        if (from > 0 || to < text.length) truncated = true;
        if (to > from || !text.length) {
            rows.push(readSegment(index, from, to));
            remaining -= to - from;
        }
    }
    return { recordingId, url: recordingAppUrl(recordingId), revision, anchorSegmentIndex: segmentIndex, anchorOffset: offset,
        segments: rows.sort((a, b) => a.segmentIndex - b.segmentIndex), truncated };
}

/** A research connection may inspect only its owner's transcript, including API-key callers. */
export async function readAccessibleTranscriptContext(actor: ApiActor, id: string, raw: unknown) {
    requireScope(actor, 'recordings:read');
    const personal: ApiActor = { ...actor, principal: { ...actor.principal, scopes: ['recordings:read'] } };
    return transcriptContext(await apiRecording(personal, id, 'read'), raw);
}

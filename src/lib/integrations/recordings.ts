import { RECORDING_LIST_PROJECTION } from '@/lib/db/recordings/list-projection';
import { buildRecordingsSort, recordingPhonePattern } from '@/lib/db/recordings/query-utils';
import { processingProgress } from '@/lib/transcription/progress';
import { ObjectId, type Filter } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import type { Recording } from '@/lib/db/types';
import { integrationDb } from './database';
import { ApiError } from './contracts';
import { companyScope, requireScope, type ApiActor } from './tokens';
import { recordingAppUrl } from './recording-links';
import { currentSummary, readerTranscript } from '@/lib/transcript-content';
import { OrganizationFilterSchema, organizationFilter } from '@/lib/recording-metadata';
import { z } from 'zod';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';

function publicProcessing(recording: Pick<Recording, 'transcriptionQueuedJobId' | 'transcriptionStatus' | 'processingStatus' | 'transcriptionEnrichmentPending'> & {
    hasTranscript?: boolean; fullTranscript?: unknown[];
}) {
    const queued = recording.transcriptionQueuedJobId && recording.transcriptionStatus !== 'processing';
    const processingStatus: Recording['processingStatus'] = queued ? {
        stage: recording.transcriptionEnrichmentPending ? 'summary' : 'transcription', state: 'running',
        code: recording.transcriptionEnrichmentPending ? 'enrichment_queued' : 'queued', providerOutcome: 'not_started',
    } : recording.processingStatus;
    return {
        transcriptionStatus: queued ? 'pending' as const : recording.transcriptionStatus,
        processingStatus,
        processingProgress: processingProgress({ ...recording, processingStatus }),
    };
}

export const RecordingStatusBatchSchema = z.object({
    recordingIds: z.array(z.string().regex(/^[a-f\d]{24}$/i)).min(1).max(100),
}).strict();

export async function readRecordingStatusBatch(actor: ApiActor, input: z.infer<typeof RecordingStatusBatchSchema>) {
    const company = await companyScope(actor, 'company:recordings:read');
    if (!company) requireScope(actor, 'recordings:read');
    const ids = [...new Set(input.recordingIds.map(id => id.toLowerCase()))];
    const rows = await (await integrationDb()).collection<Recording>(Collections.RECORDINGS).aggregate<Pick<Recording,
        '_id' | 'updatedAt' | 'transcriptionQueuedJobId' | 'transcriptionStatus' | 'processingStatus' | 'transcriptionEnrichmentPending'> &
        { hasTranscript: boolean; summaryAvailable: boolean; deletionPending: boolean }>([
        { $match: { _id: { $in: ids.map(id => new ObjectId(id)) }, ...(!company ? { authSubject: actor.principal.owner } : {}) } },
        { $project: {
            updatedAt: 1, transcriptionQueuedJobId: 1, transcriptionStatus: 1, processingStatus: 1, transcriptionEnrichmentPending: 1,
            hasTranscript: { $isArray: '$fullTranscript' },
            summaryAvailable: { $and: [{ $ne: [{ $ifNull: ['$derivedContentStale.summary', false] }, true] }, { $ne: [{ $ifNull: ['$summary', ''] }, ''] }] },
            deletionPending: { $ne: [{ $type: '$apiDeletion.requestedAt' }, 'missing'] },
        } },
    ]).toArray();
    const byId = new Map(rows.map(row => [row._id.toHexString(), row]));
    return { recordings: ids.map(id => {
        const row = byId.get(id);
        if (!row) return { id, found: false as const };
        const current = publicProcessing(row);
        return {
            id, found: true as const, updatedAt: row.updatedAt.toISOString(), ...current, processingStatus: current.processingStatus ?? null,
            summaryAvailable: row.summaryAvailable, deletionPending: row.deletionPending,
        };
    }) };
}

export function recordingResponse(recording: Recording, detail = false) {
    return { id: recording._id.toString(), url: recordingAppUrl(recording._id.toString()), contactId: recording.contactId?.toString() ?? null, contactName: recording.contactName, phoneNumber: recording.phoneNumber, fileName: recording.fileName, displayName: recording.standardizedDisplayName, fileSize: recording.fileSize, mimeType: recording.mimeType, duration: recording.duration, recordedAt: recording.recordedAt.toISOString(), createdAt: recording.createdAt.toISOString(), updatedAt: recording.updatedAt.toISOString(), ...publicProcessing(recording), tags: recording.tags, isArchived: recording.isArchived, isStarred: recording.isStarred, speakerNames: recording.speakerNames ?? {}, derivedContentStale: recording.derivedContentStale ?? {}, source: recording.integration?.source ?? null, externalId: recording.integration?.externalId ?? null, metadata: recording.integration?.metadata ?? {}, ...(detail ? {
        transcriptRevision: recording.fullTranscript?.length ? transcriptRevision(recording.fullTranscript) : null,
        transcriptVersion: recording.transcriptEdit?.version ?? 0,
        transcriptRefreshPending: !!recording.transcriptRefresh && !!recording.transcriptionEnrichmentPending,
        summary: currentSummary(recording) ?? null, transcript: readerTranscript(recording.fullTranscript) ?? null, languageCode: recording.languageCode ?? null, transcriptionProvider: recording.transcriptionProvider ?? null, transcriptionModel: recording.transcriptionModel ?? null } : {}) };
}
export async function apiRecording(actor: ApiActor, id: string, purpose: 'read' | 'download' | 'transcribe') {
    if (!/^[a-f\d]{24}$/i.test(id)) throw new ApiError(404, 'not_found', 'Recording not found.');
    const company = purpose !== 'transcribe' && await companyScope(actor, purpose === 'read' ? 'company:recordings:read' : 'company:recordings:download');
    if (!company) requireScope(actor, purpose === 'read' ? 'recordings:read' : purpose === 'download' ? 'recordings:download' : 'recordings:transcribe');
    const recording = await (await integrationDb()).collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(id), ...(!company ? { authSubject: actor.principal.owner } : {}) });
    if (!recording) throw new ApiError(404, 'not_found', 'Recording not found.');
    if (recording.apiDeletion && purpose !== 'read') throw new ApiError(409, 'recording_deletion_pending', 'The recording is being deleted.');
    return recording;
}
export async function listRecordings(actor: ApiActor, params: URLSearchParams) {
    const company = await companyScope(actor, 'company:recordings:read');
    if (!company) requireScope(actor, 'recordings:read');
    const limit = Number(params.get('limit') || 20); const page = Number(params.get('page') || 1);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(page) || page < 1 || page > 100000) throw new ApiError(400, 'invalid_query', 'limit must be 1–100 and page 1–100000.');
    const starred = params.get('isStarred');
    const organization = OrganizationFilterSchema.safeParse({ archiveState: params.get('archiveState') ?? undefined,
        isStarred: starred === 'true' ? true : starred === 'false' ? false : starred ?? undefined,
        tags: params.has('tags') ? params.getAll('tags') : undefined });
    if (!organization.success) throw new ApiError(400, 'invalid_query', 'Use active, archived or all, a boolean star filter, and at most 50 nonempty tags of 64 characters.');
    const filter: Filter<Recording> = { ...(!company ? { authSubject: actor.principal.owner } : {}), ...organizationFilter(organization.data) };
    const order = params.get('sort') ?? 'newest';
    const needs = params.get('needsTranscription') ?? 'false';
    if (!['newest', 'oldest', 'longest', 'shortest'].includes(order) || !['true', 'false'].includes(needs)) {
        throw new ApiError(400, 'invalid_query', 'Invalid recording order or transcription filter.');
    }
    if (needs === 'true') filter.transcriptionStatus = { $ne: 'completed' };
    const sort = buildRecordingsSort({
        sortBy: order === 'longest' || order === 'shortest' ? 'duration' : 'date',
        sortOrder: order === 'oldest' || order === 'shortest' ? 'asc' : 'desc',
    });
    const contactId = params.get('contactId');
    if (contactId !== null) {
        if (!/^[a-f\d]{24}$/i.test(contactId)) throw new ApiError(400, 'invalid_query', 'Use a valid recording contact ID.');
        filter.contactId = new ObjectId(contactId);
    }
    const source = params.get('source'); const externalId = params.get('externalId');
    if (source) filter['integration.source'] = source;
    if (externalId) filter['integration.externalId'] = externalId;
    const start = params.get('startDate'); const end = params.get('endDate');
    if (start || end) {
        const from = start ? new Date(start) : null; const to = end ? new Date(end.length === 10 ? `${end}T23:59:59.999Z` : end) : null;
        if ((from && isNaN(from.getTime())) || (to && isNaN(to.getTime())) || (from && to && from > to)) throw new ApiError(400, 'invalid_query', 'Invalid recording date range.');
        filter.recordedAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    }
    const search = params.get('search');
    if (search) {
        if (search.length > 200) throw new ApiError(400, 'invalid_query', 'Search exceeds 200 characters.');
        const expression = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const phone = recordingPhonePattern(search);
        filter.$or = [...['fileName', 'contactName', 'phoneNumber', 'tags', 'fullTranscript.text'].map(field => ({ [field]: { $regex: expression, $options: 'i' } })),
            ...(phone ? [{ normalizedPhoneNumber: { $regex: phone } }] : []),
            { $and: [{ 'derivedContentStale.summary': { $ne: true } }, { summary: { $regex: expression, $options: 'i' } }] }];
    }
    const collection = (await integrationDb()).collection<Recording>(Collections.RECORDINGS);
    const [recordings, totalCount] = await Promise.all([collection.find(filter, { projection: { ...RECORDING_LIST_PROJECTION, integration: 1 } }).sort({ ...sort, _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(), collection.countDocuments(filter)]);
    return { recordings: recordings.map(recording => recordingResponse(recording)), page, limit, totalCount, totalPages: Math.ceil(totalCount / limit) };
}

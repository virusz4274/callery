import { z } from 'zod';
import { getRecordingById } from '@/lib/db/recordings/read';
import { updateRecording } from '@/lib/db/recordings/write';
import type { Recording } from '@/lib/db/types';
import { recordingShares } from '@/lib/recording-shares';
import { UpdateRecordingSchema } from '@/lib/schemas';
import { TranscriptCorrectionSchema } from '@/lib/transcript-corrections';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { refreshCorrectedTranscript, RefreshSchema, saveTranscriptCorrections, transcriptEditor } from '@/lib/transcript-edit-service';
import { ApiError, TranscribeSchema } from './contracts';
import { jsonBody } from './http';
import { recordingResponse } from './recordings';
import { requireScope, type ApiActor } from './tokens';

const RetranscribeSchema = TranscribeSchema.extend({
    reprocess: z.literal(true).optional(),
    replaceTranscriptEdits: z.object({
        expectedRevision: z.string().regex(/^[a-f\d]{64}$/),
        expectedVersion: z.number().int().min(0),
    }).strict().optional(),
}).refine(body => Boolean(body.reprocess) === Boolean(body.replaceTranscriptEdits),
    'Confirm replacing the current transcript with its revision and version.');

export async function transcriptionRequest(actor: ApiActor, recording: Recording, request: Request) {
    const { reprocess, ...options } = await jsonBody(request, RetranscribeSchema);
    if (reprocess) {
        requireScope(actor, 'recordings:edit');
        requireScope(actor, 'recordings:read');
        const confirmation = options.replaceTranscriptEdits;
        if (!recording.fullTranscript?.length || confirmation?.expectedRevision !== transcriptRevision(recording.fullTranscript)
            || confirmation.expectedVersion !== (recording.transcriptEdit?.version ?? 0)) {
            throw new ApiError(409, 'transcript_changed', 'Review the current transcript before replacing it.');
        }
    }
    return { reprocess, options };
}

const OrganizeSchema = UpdateRecordingSchema.pick({
    isStarred: true, isArchived: true, tags: true, expectedTags: true,
}).strict().refine(input => input.isStarred !== undefined || input.isArchived !== undefined || input.tags !== undefined,
    'Choose an organization change.').refine(input => !!input.tags === !!input.expectedTags, 'Supply tags and expectedTags together.');
const ShareSchema = z.object({ expiresAt: z.iso.datetime({ offset: true }).refine(value => Date.parse(value) > Date.now(), 'Choose a future expiration.') }).strict();

// The web action accepts the account the editor was opened under. A delegated
// request can only use its authenticated account and cannot supply that field.
function forOwner<T>(owner: string, schema: z.ZodType<T>) {
    return z.preprocess(body => {
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.hasOwn(body, 'expectedActor')) return null;
        return { ...body, expectedActor: owner };
    }, schema);
}

function missing() { return new ApiError(404, 'not_found', 'Recording or action not found.'); }

export async function handleRecordingAction(actor: ApiActor, path: string[], request: Request) {
    const [id, action, subpath] = path;
    const { method } = request;
    const share = action === 'shares' && (path.length === 2 && ['GET', 'POST'].includes(method) || path.length === 3 && method === 'DELETE');
    const refresh = path.length === 3 && method === 'POST' && action === 'transcript' && subpath === 'refresh';
    const edit = path.length === 2 && (method === 'GET' && action === 'editor' || method === 'POST' && ['transcript', 'organize'].includes(action));
    if (!(share || refresh || edit) || !/^[a-f\d]{24}$/i.test(id)) throw missing();

    requireScope(actor, 'recordings:read');
    requireScope(actor, share ? 'recordings:share' : 'recordings:edit');
    if (refresh) requireScope(actor, 'recordings:transcribe');
    if (share && method !== 'DELETE') requireScope(actor, 'recordings:download');
    // Even keys with company-wide read access may only change their own recording.
    const owner = actor.principal.owner;
    const recording = await getRecordingById(id, owner);
    if (!recording || recording.authSubject !== owner) throw missing();
    if (recording.apiDeletion) throw new ApiError(409, 'recording_deletion_pending', 'The recording is being deleted.');

    if (share) {
        try {
            if (method === 'GET') return { shares: await recordingShares.list(owner, id) };
            if (method === 'POST') return await recordingShares.create(owner, id, (await jsonBody(request, ShareSchema)).expiresAt);
            await recordingShares.revoke(owner, subpath, id);
            return { revoked: true };
        } catch (error) {
            if (error instanceof Error) {
                if (error.message === 'Share link not found.' || error.message === 'Recording not found.') throw missing();
                if (['Public sharing is disabled for company recordings.', 'This account cannot share recordings.'].includes(error.message)) {
                    throw new ApiError(403, 'sharing_disabled', error.message);
                }
            }
            throw error;
        }
    }
    if (action === 'organize') {
        const { expectedTags, ...changes } = await jsonBody(request, OrganizeSchema);
        const updated = await updateRecording(id, owner, changes, expectedTags);
        if (!updated) throw new ApiError(409, 'recording_changed', 'The recording changed. Reload before saving.');
        return recordingResponse(updated, true);
    }
    if (action === 'editor') return transcriptEditor(recording);
    try {
        if (refresh) {
            const body = await jsonBody(request, forOwner(owner, RefreshSchema));
            const result = await refreshCorrectedTranscript(recording, body);
            if (!result.success) throw new ApiError(409, 'processing_review_required', result.error);
            return { message: result.message };
        }
        const body = await jsonBody(request, forOwner(owner, TranscriptCorrectionSchema));
        return recordingResponse(await saveTranscriptCorrections(recording, body), true);
    } catch (error) {
        if (error instanceof ApiError) throw error;
        // Keep database and provider diagnostics out of the public response.
        if (error instanceof Error && /^(This transcript changed|The transcript changed|A transcript segment no longer exists|A speaker no longer exists|No transcript is available|Finish or review|Processing or another edit started)/.test(error.message)) {
            throw new ApiError(409, 'transcript_changed', 'The transcript or its processing state changed. Keep your draft and reload.');
        }
        throw error;
    }
}

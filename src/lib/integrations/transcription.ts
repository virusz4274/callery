import { z } from 'zod';
import {
    createTranscriptionBatch, createTranscriptionImport, listTranscriptionWorkspace, readTranscriptionBatchProgress,
    updateTranscriptionBatch,
} from '@/lib/transcription/batches';
import { draftProvider, planBatchSelection } from '@/lib/transcription/batch-plan';
import type { BatchProgress, BatchProvider, BatchResponse, WaitingRecording } from '@/lib/transcription/batch-types';
import { ApiError } from './contracts';
import { wakeRecordingJobs } from './dispatch-wake';
import { jsonBody } from './http';
import { getSearchIndexingStatus, IndexingScopeSchema, startSearchIndexing } from './search-indexing';
import { requireScope, type ApiActor } from './tokens';

const IndexingRequest = z.union([
    z.object({ scope: IndexingScopeSchema }).strict(),
    z.object({ scope: IndexingScopeSchema, approvedMaximum: z.number().int().min(1).max(100), approveProcessing: z.literal(true) }).strict(),
]);

// Only return structured processing failures to API clients.
function publicBatch(batch: BatchProgress) {
    return { ...batch, error: undefined, recordings: batch.recordings.map(row => ({ ...row, error: undefined })) };
}

// Match the web review, including callback availability, duration limits and
// per-recording rounding. The server still checks the selection under its lock.
export function providerWeights(row: WaitingRecording, providers: BatchProvider[]) {
    return Object.fromEntries(providers.flatMap(provider => {
        const quote = planBatchSelection([row], providers, provider.id, '').groups[0];
        return quote ? [[provider.id, quote.weightedSeconds]] : [];
    }));
}

function workspaceBatch(batch: BatchResponse, providers: BatchProvider[]) {
    if (batch.status !== 'draft') return publicBatch(batch);
    const options = providers.map(provider => draftProvider(provider, batch));
    return publicBatch({ ...batch, recordings: batch.recordings.map(row => ({ ...row, providerWeights: providerWeights(row, options) })) });
}

export async function handleTranscription(actor: ApiActor, path: string[], request: Request) {
    const owner = actor.principal.owner;
    const [resource, id] = path;
    if (resource === 'imports' && path.length === 1 && request.method === 'POST') {
        requireScope(actor, 'recordings:upload');
        await jsonBody(request, z.object({}).strict());
        return { ...await createTranscriptionImport(owner), mode: 'held' };
    }
    requireScope(actor, 'recordings:read');
    if (resource === 'workspace' && path.length === 1 && request.method === 'GET') {
        const query = new URL(request.url).searchParams;
        const result = await listTranscriptionWorkspace(owner, {
            waitingAfter: query.get('waitingAfter'), batchesAfter: query.get('batchesAfter'),
        });
        return { ...result,
            waiting: result.waiting.map(row => ({ ...row, providerWeights: providerWeights(row, result.providers) })),
            batches: result.batches.map(batch => workspaceBatch(batch, result.providers)),
        };
    }
    if (resource === 'progress' && path.length === 1 && request.method === 'GET') {
        const ids = new URL(request.url).searchParams.getAll('id');
        return { batches: (await readTranscriptionBatchProgress(owner, ids)).map(publicBatch) };
    }
    if (resource === 'indexing' && path.length === 1 && request.method === 'POST') {
        requireScope(actor, 'recordings:transcribe');
        const input = await jsonBody(request, IndexingRequest);
        if ('approvedMaximum' in input) {
            const result = await startSearchIndexing(owner, input.scope, input.approvedMaximum);
            if (!result.success) throw new ApiError(409, 'indexing_unavailable', result.error);
            return { queued: result.queued, alreadyReady: result.alreadyReady, needsReview: result.needsReview };
        }
        const result = await getSearchIndexingStatus(owner, input.scope);
        if (!result.success) throw new ApiError(409, 'indexing_unavailable', result.error);
        return { status: result.status };
    }
    if (resource === 'batches' && path.length <= 2 && request.method === 'POST') {
        requireScope(actor, 'recordings:transcribe');
        const body = await jsonBody(request, z.record(z.string(), z.unknown()));
        if (path.length === 1) return { batch: publicBatch(await createTranscriptionBatch(owner, body)) };
        const { approveProcessing, ...change } = body;
        // The service compares this snapshot under its owner lock. Starting,
        // resuming or retrying work never follows from merely saving a draft.
        if (change.action === 'start' || change.action === 'resume' || change.action === 'retry') {
            if (approveProcessing !== true || !Array.isArray(change.recordingIds) || !change.provider || !change.model ||
                typeof change.reviewedMultiplier !== 'number' || !(change.reviewedMultiplier > 0)) {
                throw new ApiError(400, 'approval_required', 'Review the recordings, provider, model and multiplier before approving processing.');
            }
        }
        const result = await updateTranscriptionBatch(owner, id, change);
        if (result.batch?.status === 'running') wakeRecordingJobs({ fillCapacity: true });
        return result.batch ? { batch: publicBatch(result.batch) } : { success: true };
    }
    throw new ApiError(404, 'not_found', 'Transcription endpoint not found.');
}

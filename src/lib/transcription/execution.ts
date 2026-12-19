import { ObjectId } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { UpdateRecordingInput, Recording } from '@/lib/db/types';
import type { TranscriptionExecution } from './manual';
import { assertProcessingLease } from '@/lib/processing-coordinator';

function recordingPatch(patch: UpdateRecordingInput) {
    const entries = Object.entries(patch), unset: Record<string, ''> = Object.fromEntries(entries.filter(([, value]) => value === undefined).map(([key]) => [key, '' as const]));
    return { $set: { ...Object.fromEntries(entries.filter(([, value]) => value !== undefined)), updatedAt: new Date() }, ...(Object.keys(unset).length ? { $unset: unset } : {}) };
}

function liveRecordingLease(execution: TranscriptionExecution) {
    if (execution.slotId === undefined) return {};
    return { 'processingLease.kind': 'processing', 'processingLease.jobId': execution.jobId,
        'processingLease.attemptId': execution.attemptId, 'processingLease.reviewAt': { $exists: false },
        'processingLease.until': { $gt: new Date() } };
}

/** Fence late provider responses and checkpoints after another attempt took over. */
export async function updateTranscriptionAttempt(owner: string, id: string, execution: TranscriptionExecution, patch: UpdateRecordingInput) {
    const db = await getMongoDb();
    await assertProcessingLease(owner, id, execution, db);
    const result = await db.collection(Collections.RECORDINGS).updateOne({
        _id: new ObjectId(id), authSubject: owner,
        transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
        ...liveRecordingLease(execution),
    }, recordingPatch(patch));
    if (!result.matchedCount) throw new Error('A newer transcription attempt owns this recording.');
}

/** Ordinary completion and late callbacks contend for the same canonical result. */
export async function saveAcceptedTranscriptionResult(owner: string, id: string,
    previous: Pick<Recording, 'externalTranscriptionId' | 'transcriptionResultAttemptId' | 'transcriptionReceipt'>,
    execution: TranscriptionExecution, patch: UpdateRecordingInput, deferred: boolean): Promise<boolean> {
    if (previous.transcriptionResultAttemptId === execution.attemptId) return false;
    const db = await getMongoDb();
    if (!deferred) await assertProcessingLease(owner, id, execution, db);
    const receipt = previous.transcriptionReceipt;
    const stampReady = Boolean(receipt && receipt.readyAt === undefined);
    const result = await db.collection<Recording>(Collections.RECORDINGS).updateOne({
        _id: new ObjectId(id), authSubject: owner, transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
        transcriptionResultAttemptId: previous.transcriptionResultAttemptId ?? { $exists: false },
        'transcriptionReceipt.id': receipt?.id ?? { $exists: false },
        ...(stampReady ? { 'transcriptionReceipt.readyAt': { $exists: false } } : {}),
        ...(deferred ? { externalTranscriptionId: previous.externalTranscriptionId ?? { $exists: false } } : {}),
        ...(!deferred ? { ...liveRecordingLease(execution), transcriptionStatus: { $in: ['pending', 'processing'] as const } } : {}),
    }, {
        ...recordingPatch(patch),
        ...(stampReady ? { $currentDate: { 'transcriptionReceipt.readyAt': true } } : {}),
    });
    return result.matchedCount === 1;
}

/** One recording CAS includes payload and checkpoint. Concurrent/old responses
 * cannot overwrite a new transcript or issue the same planned call twice. */
export async function updateEnrichmentCheckpoint(owner: string, id: string, previous: Pick<Recording, 'aiWorkRevision' | 'fullTranscript' | 'transcriptionResultAttemptId'>,
    patch: UpdateRecordingInput, execution?: TranscriptionExecution, bindTranscriptionAttempt = true): Promise<number> {
    const db = await getMongoDb();
    if (execution) await assertProcessingLease(owner, id, execution, db);
    const result = await db.collection<Recording>(Collections.RECORDINGS).updateOne({
        _id: new ObjectId(id), authSubject: owner,
        ...(execution && bindTranscriptionAttempt ? { transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
            transcriptionStatus: { $in: ['pending', 'processing'] as const } } : {}),
        ...(execution ? liveRecordingLease(execution) : {}),
        ...(previous.aiWorkRevision === undefined ? { aiWorkRevision: { $exists: false } } : { aiWorkRevision: previous.aiWorkRevision }),
        fullTranscript: previous.fullTranscript,
        ...(previous.transcriptionResultAttemptId ? { transcriptionResultAttemptId: previous.transcriptionResultAttemptId } : {}),
    }, { ...recordingPatch(patch), $inc: { aiWorkRevision: 1 } });
    if (!result.matchedCount) throw new Error('A newer processing checkpoint or transcript owns this recording. Reload before continuing.');
    return (previous.aiWorkRevision || 0) + 1;
}

/** Accept an authenticated late provider response without acquiring a paid-work slot.
 * The queue reacquires that slot before enrichment; no ASR is submitted here. */
export async function updateDeferredTranscriptionResult(owner: string, id: string, previous: Pick<Recording, 'externalTranscriptionId' | 'transcriptionResultAttemptId'>,
    execution: TranscriptionExecution, patch: UpdateRecordingInput) {
    const db = await getMongoDb();
    const result = await db.collection<Recording>(Collections.RECORDINGS).updateOne({
        _id: new ObjectId(id), authSubject: owner, transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
        ...(previous.externalTranscriptionId ? { externalTranscriptionId: previous.externalTranscriptionId } : { externalTranscriptionId: { $exists: false } }),
        ...(previous.transcriptionResultAttemptId ? { transcriptionResultAttemptId: previous.transcriptionResultAttemptId } : { transcriptionResultAttemptId: { $exists: false } }),
    }, recordingPatch(patch));
    if (!result.matchedCount) throw new Error('A newer transcription attempt owns this recording.');
}

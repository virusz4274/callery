import { randomUUID } from 'node:crypto';
import { MongoServerError, ObjectId, type Db } from 'mongodb';
import type { SonioxWebhookPayload } from '@/services/transcription/soniox/soniox-api-types';
import { billingEnabled, serverEnv } from '@/lib/config';
import type { Recording } from '@/lib/db/types';
import type { IngestionJob } from '@/lib/integrations/jobs';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { readProcessingCoordinator } from '@/lib/processing-coordinator';
import { transcriptionProviderV1Url } from '@/services/transcription/provider-url';
import { readBoundedTranscriptionText } from '@/services/transcription/response';
import { applySonioxCallback, type SonioxCallbackIdentity } from './soniox-callback';

const INBOX = 'soniox_callback_inbox';
const JOBS = 'integration_jobs';
const LEASE_MS = 2 * 60_000;
const RETRY_MS = [30_000, 120_000, 300_000, 900_000, 3600_000];
const RECONCILE_INTERVAL_MS = 5 * 60_000;

interface ProviderAttempt {
    authSubject: string;
    recordingId: string;
    externalIds?: string[];
}

interface InboxEntry {
    _id: string;
    attemptId: string;
    payload: SonioxWebhookPayload;
    state: 'pending' | 'working' | 'completed' | 'needs_review';
    createdAt: Date;
    nextAttemptAt: Date;
    leaseToken?: string;
    leaseUntil?: Date;
    attempts: number;
    deleteProviderResultAt?: Date;
}

async function resolveIdentity(db: Db, attemptId: string, providerId: string): Promise<SonioxCallbackIdentity | undefined> {
    const accepted = await db.collection<ProviderAttempt>('billing_provider_attempts')
        .findOne({ provider: 'soniox', 'receipt.sourceAttemptId': attemptId });
    if (!accepted || accepted.externalIds?.length && !accepted.externalIds.includes(providerId)) return;
    const job = await db.collection<IngestionJob>(JOBS).findOne({ attemptId, owner: accepted.authSubject, recordingId: accepted.recordingId });
    return { attemptId, authSubject: accepted.authSubject, recordingId: accepted.recordingId, jobId: job?._id ?? '' };
}

export async function persistSonioxCallback(attemptId: string, payload: SonioxWebhookPayload, database?: Db): Promise<boolean> {
    const db = database ?? await getMongoDb();
    if (!await resolveIdentity(db, attemptId, payload.id)) return false;
    const now = new Date();
    try {
        await db.collection<InboxEntry>(INBOX).updateOne({ _id: `${attemptId}:${payload.status}:${payload.id}` }, { $setOnInsert: {
            attemptId, payload, state: 'pending', createdAt: now, nextAttemptAt: now, attempts: 0,
        } }, { upsert: true });
    } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
    }
    return true;
}

export async function processSonioxCallbackInbox(database: Db, limit = 1): Promise<number> {
    if (!billingEnabled()) return 0;
    const inbox = database.collection<InboxEntry>(INBOX);
    let processed = 0;
    for (let index = 0; index < limit; index++) {
        const now = new Date(), leaseToken = randomUUID();
        const entry = await inbox.findOneAndUpdate({ $or: [
            { state: 'pending', nextAttemptAt: { $lte: now } },
            { state: 'working', leaseUntil: { $lte: now } },
        ] }, {
            $set: { state: 'working', leaseToken, leaseUntil: new Date(+now + LEASE_MS) },
            $inc: { attempts: 1 },
        }, { sort: { nextAttemptAt: 1, _id: 1 }, returnDocument: 'after' });
        if (!entry) break;

        const identity = await resolveIdentity(database, entry.attemptId, entry.payload.id);
        const result = identity ? await applySonioxCallback(identity, entry.payload, database)
            : { httpStatus: 200, body: { status: 'ignored_stale_attempt' } };
        const retry = result.httpStatus >= 500 || result.body.status === 'processing';
        const delay = RETRY_MS[entry.attempts - 1];
        const state = retry && delay !== undefined ? 'pending'
            : retry || result.httpStatus >= 400 ? 'needs_review' : 'completed';
        const removable = ['queued', 'completed', 'error_recorded', 'financial_receipt_retained'].includes(result.body.status ?? '');
        await inbox.updateOne({ _id: entry._id, leaseToken, state: 'working' }, {
            $set: { state, nextAttemptAt: new Date(Date.now() + (delay ?? 0)),
                ...(removable ? { deleteProviderResultAt: new Date() } : {}) },
            $unset: { leaseToken: '', leaseUntil: '' },
        });
        if (state === 'completed') processed++;
        if (removable) await cleanupSonioxProviderResults(database, 1);
    }
    return processed;
}

/** A missed callback is recovered by fetching the submitted provider ID. No new audio is sent. */
export async function reconcileSonioxProviderWaits(db: Db, limit = 4): Promise<number> {
    const apiKey = serverEnv.SONIOX_API_KEY;
    if (!billingEnabled() || !apiKey) return 0;
    const jobs = db.collection<IngestionJob>(JOBS);
    const now = new Date();
    let recovered = 0;
    const pending = (await readProcessingCoordinator(db)).waits
        .filter(wait => wait.provider === 'soniox' && wait.state !== 'reserved');
    let checked = 0;
    for (const wait of pending) {
        if (checked >= limit) break;
        const job = await jobs.findOneAndUpdate({
            _id: wait.jobId, attemptId: wait.attemptId, state: { $in: ['submitted', 'needs_review'] },
            startedAt: { $lte: new Date(+now - RECONCILE_INTERVAL_MS) },
            $or: [{ nextProviderCheckAt: { $exists: false } }, { nextProviderCheckAt: { $lte: now } }],
        }, { $set: { nextProviderCheckAt: new Date(+now + RECONCILE_INTERVAL_MS) } }, {
            returnDocument: 'after',
        });
        if (!job?.attemptId) continue;
        checked++;
        const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({
            _id: new ObjectId(job.recordingId), authSubject: job.owner, transcriptionAttemptId: job.attemptId,
        }, { projection: { externalTranscriptionId: 1, transcriptionResultAttemptId: 1 } });
        if (recording?.transcriptionResultAttemptId === job.attemptId) continue;
        const accepted = await db.collection<ProviderAttempt>('billing_provider_attempts')
            .findOne({ provider: 'soniox', 'receipt.sourceAttemptId': job.attemptId });
        const providerId = recording?.externalTranscriptionId
            || (accepted?.externalIds?.length === 1 ? accepted.externalIds[0] : undefined);
        if (!providerId) continue;
        try {
            const response = await fetch(transcriptionProviderV1Url(serverEnv.SONIOX_API_BASE_URL, `transcriptions/${encodeURIComponent(providerId)}`), {
                headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) {
                await response.body?.cancel();
                continue;
            }
            const payload = JSON.parse(await readBoundedTranscriptionText(response, 32 * 1024)) as SonioxWebhookPayload;
            if (payload.id === providerId && (payload.status === 'completed' || payload.status === 'error')
                && await persistSonioxCallback(job.attemptId, { id: payload.id, status: payload.status }, db)) recovered++;
        } catch {
            // Temporary reads do not settle a receipt or create a second provider request.
        }
    }
    return recovered;
}

/** Retire the remote copy after the local inbox has committed its authoritative outcome. */
export async function cleanupSonioxProviderResults(db: Db, limit = 2): Promise<void> {
    const apiKey = serverEnv.SONIOX_API_KEY;
    if (!apiKey) return;
    const inbox = db.collection<InboxEntry>(INBOX);
    for (let index = 0; index < limit; index++) {
        const now = new Date(), next = new Date(+now + RECONCILE_INTERVAL_MS);
        const entry = await inbox.findOneAndUpdate({ state: 'completed', deleteProviderResultAt: { $lte: now } }, {
            $set: { deleteProviderResultAt: next },
        }, { sort: { deleteProviderResultAt: 1, _id: 1 }, returnDocument: 'after' });
        if (!entry) break;
        try {
            const response = await fetch(transcriptionProviderV1Url(serverEnv.SONIOX_API_BASE_URL, `transcriptions/${encodeURIComponent(entry.payload.id)}`), {
                method: 'DELETE', headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000),
            });
            await response.body?.cancel();
            if (response.ok || response.status === 404) {
                await inbox.updateOne({ _id: entry._id, deleteProviderResultAt: next }, { $unset: { deleteProviderResultAt: '' } });
            }
        } catch {
            // The saved recording and financial receipt already settled. Retry cleanup independently.
        }
    }
}

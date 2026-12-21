import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { MongoServerError, ObjectId, type Db } from 'mongodb';
import { z } from 'zod';
import { getAuthSecret } from '@/lib/auth/config';
import type { Recording, User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { ApiError } from './contracts';
import { IntegrationCollections, integrationDb } from './database';
import type { IngestionJob } from './jobs';
import { RECORDING_WEBHOOK_DELIVERIES, RECORDING_WEBHOOKS, recordingWebhookEvent, recordingWebhooksSupported, type RecordingWebhookEvent } from './recording-webhook-events';
import { requireScope, tokenIsActive, type ApiActor, type ApiToken } from './tokens';

const MAX_ENDPOINTS = 5;
const DELIVERY_TTL_MS = 30 * 86400_000;
const RETRY_MS = [60_000, 300_000, 1200_000, 3600_000, 6 * 3600_000, 24 * 3600_000];
const LEASE_MS = 60_000;
const PROCESSING_WINDOW_MS = 15_000;
const DELIVERY_WORKERS = 5;
const DELIVERIES_PER_WORKER = 20;
const VALID_ID = /^[a-f\d-]{36}$/;
const DELIVERY_ID = /^[a-f\d]{64}$/;

export const webhookEndpointSchema = z.object({ url: z.string().trim().min(1).max(2048).url() }).strict();

interface RecordingWebhook {
    _id: string;
    owner: string;
    tokenId: string;
    slot: number;
    url: string;
    encryptedSecret: string;
    createdAt: Date;
}

interface WebhookDelivery {
    _id: string;
    owner: string;
    webhookId: string;
    event: RecordingWebhookEvent;
    state: 'pending' | 'delivered' | 'failed';
    attempts: number;
    attemptsSinceReplay?: number;
    nextAttemptAt: Date;
    createdAt: Date;
    expiresAt: Date;
    lease?: { token: string; until: Date };
    lastAttemptAt?: Date;
    lastHttpStatus?: number;
    lastOutcome?: string;
}

function endpointResponse(endpoint: RecordingWebhook) {
    return { id: endpoint._id, url: endpoint.url, createdAt: endpoint.createdAt.toISOString() };
}

function deliveryResponse(delivery: WebhookDelivery) {
    return {
        id: delivery._id, event: delivery.event, state: delivery.state, attempts: delivery.attempts,
        nextAttemptAt: delivery.state === 'pending' ? delivery.nextAttemptAt.toISOString() : null,
        lastAttemptAt: delivery.lastAttemptAt?.toISOString() ?? null, lastHttpStatus: delivery.lastHttpStatus ?? null,
        lastOutcome: delivery.lastOutcome ?? null, expiresAt: delivery.expiresAt.toISOString(),
    };
}

function encryptionKey() {
    return createHmac('sha256', getAuthSecret()).update('callery:recording-webhook-signing-secret:v1').digest();
}

function encryptSecret(secret: string, endpointId: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
    cipher.setAAD(Buffer.from(endpointId));
    const value = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), value].map(part => part.toString('base64url')).join('.');
}

function decryptSecret(endpoint: RecordingWebhook): string {
    const [iv, tag, value] = endpoint.encryptedSecret.split('.').map(part => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAAD(Buffer.from(endpoint._id));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(value), decipher.final()]).toString('utf8');
}

function assertWebhookRuntime() {
    if (!recordingWebhooksSupported()) throw new ApiError(501, 'webhooks_unavailable', 'Outbound recording webhooks are available on Node.js deployments.');
}

function assertWebhookManagement(actor: ApiActor) {
    assertWebhookRuntime();
    requireScope(actor, 'webhooks:manage');
    if (actor.principal.kind !== 'api-key') throw new ApiError(403, 'api_key_required', 'Use an API key to manage recording webhooks.');
}

async function activeWebhook(db: Db, owner: string, webhookId: string) {
    const endpoint = VALID_ID.test(webhookId) ? await db.collection<RecordingWebhook>(RECORDING_WEBHOOKS).findOne({ _id: webhookId, owner }) : null;
    if (!endpoint) throw new ApiError(404, 'not_found', 'Recording webhook not found.');
    return endpoint;
}

async function webhookKeyActive(db: Db, endpoint: Pick<RecordingWebhook, 'tokenId' | 'owner'>) {
    const [owner, token] = await Promise.all([
        db.collection<User>(Collections.USERS).findOne({ authSubject: endpoint.owner }),
        db.collection<ApiToken>(IntegrationCollections.tokens).findOne({ _id: endpoint.tokenId, owner: endpoint.owner }),
    ]);
    return !!token && token.scopes.includes('webhooks:manage') && tokenIsActive(token, owner);
}

export async function createRecordingWebhook(actor: ApiActor, input: z.infer<typeof webhookEndpointSchema>, database?: Db) {
    assertWebhookManagement(actor);
    return registerWebhook(actor.principal.owner, actor.principal.credentialId, input.url, database);
}

export async function createSessionRecordingWebhook(owner: string, input: { tokenId: string; url: string }, database?: Db) {
    assertWebhookRuntime();
    const db = database ?? await integrationDb();
    // An ID selected in Settings is not proof of ownership or permission.
    if (!await webhookKeyActive(db, { owner, tokenId: input.tokenId })) {
        throw new ApiError(403, 'api_key_inactive', 'Select an active API key that can manage recording webhooks.');
    }
    const created = await registerWebhook(owner, input.tokenId, input.url, db);
    return { ...created, tokenId: input.tokenId };
}

async function registerWebhook(owner: string, tokenId: string, destination: string, database?: Db) {
    const { parseRecordingWebhookUrl } = await import('./recording-webhook-transport');
    let url: string;
    try { url = parseRecordingWebhookUrl(destination).href; }
    catch { throw new ApiError(400, 'invalid_webhook_url', 'Use a public HTTPS hostname on port 443.'); }
    const db = database ?? await integrationDb();
    const records = db.collection<RecordingWebhook>(RECORDING_WEBHOOKS);
    const _id = randomUUID();
    const signingSecret = randomBytes(32).toString('base64url');
    const endpoint = { _id, owner, tokenId, url,
        encryptedSecret: encryptSecret(signingSecret, _id), createdAt: new Date() };
    for (let slot = 0; slot < MAX_ENDPOINTS; slot++) {
        try {
            await records.insertOne({ ...endpoint, slot });
            if (!await webhookKeyActive(db, endpoint)) {
                await records.deleteOne({ _id, owner: endpoint.owner });
                throw new ApiError(403, 'api_key_inactive', 'The registering API key is no longer active.');
            }
            return { ...endpointResponse({ ...endpoint, slot }), signingSecret };
        } catch (error) {
            if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
        }
    }
    throw new ApiError(409, 'webhook_limit', `An account can register up to ${MAX_ENDPOINTS} webhook endpoints.`);
}

async function ownerWebhooks(owner: string, database?: Db) {
    const db = database ?? await integrationDb();
    return db.collection<RecordingWebhook>(RECORDING_WEBHOOKS).find({ owner })
        .sort({ createdAt: -1, _id: 1 }).limit(MAX_ENDPOINTS).toArray();
}

export async function listRecordingWebhooks(actor: ApiActor, database?: Db) {
    assertWebhookManagement(actor);
    return (await ownerWebhooks(actor.principal.owner, database)).map(endpointResponse);
}

export async function listSessionRecordingWebhooks(owner: string, database?: Db) {
    if (!recordingWebhooksSupported()) return { supported: false, webhooks: [] };
    const endpoints = await ownerWebhooks(owner, database);
    return { supported: true, webhooks: endpoints.map(endpoint => ({ ...endpointResponse(endpoint), tokenId: endpoint.tokenId })) };
}

export async function deleteRecordingWebhook(actor: ApiActor, webhookId: string, database?: Db) {
    assertWebhookManagement(actor);
    return deleteOwnerRecordingWebhook(actor.principal.owner, webhookId, database);
}

export async function deleteOwnerRecordingWebhook(owner: string, webhookId: string, database?: Db) {
    assertWebhookRuntime();
    const db = database ?? await integrationDb();
    await activeWebhook(db, owner, webhookId);
    await db.collection<RecordingWebhook>(RECORDING_WEBHOOKS).deleteOne({ _id: webhookId, owner });
    await db.collection<WebhookDelivery>(RECORDING_WEBHOOK_DELIVERIES).deleteMany({ webhookId, owner });
    return { deleted: true };
}

export async function listRecordingWebhookDeliveries(actor: ApiActor, webhookId: string, database?: Db) {
    assertWebhookManagement(actor);
    const db = database ?? await integrationDb();
    await activeWebhook(db, actor.principal.owner, webhookId);
    const deliveries = await db.collection<WebhookDelivery>(RECORDING_WEBHOOK_DELIVERIES).find({ webhookId, owner: actor.principal.owner, expiresAt: { $gt: new Date() } })
        .sort({ lastAttemptAt: -1, createdAt: -1, _id: -1 }).limit(50).toArray();
    return deliveries.map(deliveryResponse);
}

export async function replayRecordingWebhookDelivery(actor: ApiActor, webhookId: string, deliveryId: string, database?: Db) {
    assertWebhookManagement(actor);
    const db = database ?? await integrationDb();
    await activeWebhook(db, actor.principal.owner, webhookId);
    if (!DELIVERY_ID.test(deliveryId)) throw new ApiError(404, 'not_found', 'Webhook delivery not found.');
    const now = new Date();
    const deliveries = db.collection<WebhookDelivery>(RECORDING_WEBHOOK_DELIVERIES);
    const filter = { _id: deliveryId, webhookId, owner: actor.principal.owner, expiresAt: { $gt: now } };
    const replayed = await deliveries.findOneAndUpdate({ ...filter, state: { $in: ['delivered', 'failed'] } }, {
        $set: { state: 'pending', attemptsSinceReplay: 0, nextAttemptAt: now }, $unset: { lease: '' },
    }, { returnDocument: 'after' });
    if (replayed) return deliveryResponse(replayed);
    const current = await deliveries.findOne(filter);
    if (!current) throw new ApiError(404, 'not_found', 'Webhook delivery not found.');
    return deliveryResponse(current);
}

async function queueDeliveries(db: Db, owner: string, event: RecordingWebhookEvent) {
    const date = new Date(event.occurredAt);
    const expiresAt = new Date(date.getTime() + DELIVERY_TTL_MS);
    if (expiresAt <= new Date()) return;
    const records = db.collection<RecordingWebhook>(RECORDING_WEBHOOKS);
    const endpoints = await records.find({ owner, createdAt: { $lte: date } }).limit(MAX_ENDPOINTS).toArray();
    const deliveries = db.collection<WebhookDelivery>(RECORDING_WEBHOOK_DELIVERIES);
    for (const endpoint of endpoints) {
        const _id = createHash('sha256').update(`${endpoint._id}:${event.id}`).digest('hex');
        await deliveries.updateOne({ _id }, { $setOnInsert: {
            owner, webhookId: endpoint._id, event, state: 'pending', attempts: 0, nextAttemptAt: date, createdAt: date, expiresAt,
        } }, { upsert: true });
        // Endpoint removal, including whole-account erasure, can race with fanout.
        if (!await records.findOne({ _id: endpoint._id, owner }, { projection: { _id: 1 } })) await deliveries.deleteOne({ _id, owner });
    }
}

export async function enqueueRecordingDeletionWebhook(db: Db, input: { owner: string; recordingId: string; occurredAt: Date }) {
    if (!recordingWebhooksSupported()) return;
    await queueDeliveries(db, input.owner, recordingWebhookEvent(input.owner, input.recordingId, 'deleted', [], input.occurredAt));
}

async function materializeRecordingWebhooks(db: Db) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    for await (const job of jobs.find({ 'webhookEvents.0': { $exists: true } }).sort({ createdAt: 1, _id: 1 }).limit(50)) {
        for (const event of job.webhookEvents ?? []) {
            await queueDeliveries(db, job.owner, event);
            await jobs.updateOne({ _id: job._id, owner: job.owner }, { $pull: { webhookEvents: event } });
        }
    }
}

type WebhookTestEvent = { id: string; type: 'webhook.test'; occurredAt: string };
type DeliveryAttempt = { retry: boolean; code: string; status?: number };

export function recordingWebhookHeaders(event: RecordingWebhookEvent | WebhookTestEvent, body: string, secret: string, now = new Date()) {
    const timestamp = Math.floor(now.getTime() / 1000).toString();
    const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
    return { 'Content-Type': 'application/json', 'Callery-Webhook-Id': event.id, 'Callery-Webhook-Timestamp': timestamp, 'Callery-Webhook-Signature': `v1=${signature}` };
}

async function sendSignedEvent(endpoint: RecordingWebhook, event: RecordingWebhookEvent | WebhookTestEvent): Promise<DeliveryAttempt> {
    let secret: string;
    try { secret = decryptSecret(endpoint); }
    catch { return { retry: false, code: 'signing_secret_unavailable' }; }
    const { sendRecordingWebhook } = await import('./recording-webhook-transport');
    const body = JSON.stringify(event);
    return sendRecordingWebhook(endpoint.url, body, recordingWebhookHeaders(event, body, secret));
}

async function webhookDeliveryAttempt(db: Db, delivery: WebhookDelivery): Promise<DeliveryAttempt> {
    const endpoint = await db.collection<RecordingWebhook>(RECORDING_WEBHOOKS).findOne({ _id: delivery.webhookId, owner: delivery.owner });
    if (!endpoint || !await webhookKeyActive(db, endpoint)) return { retry: false, code: 'endpoint_unavailable' };
    return sendSignedEvent(endpoint, delivery.event);
}

export async function testSessionRecordingWebhook(owner: string, webhookId: string, database?: Db) {
    assertWebhookRuntime();
    const db = database ?? await integrationDb();
    const endpoint = await activeWebhook(db, owner, webhookId);
    if (!await webhookKeyActive(db, endpoint)) throw new ApiError(403, 'api_key_inactive', 'The registering API key is no longer active.');
    const attempt = await sendSignedEvent(endpoint, { id: randomUUID(), type: 'webhook.test', occurredAt: new Date().toISOString() });
    if (attempt.code === 'signing_secret_unavailable') {
        throw new ApiError(409, attempt.code, 'The signing secret is unavailable. Recreate this webhook and update the secret in your CRM.');
    }
    return { delivered: attempt.code === 'delivered', httpStatus: attempt.status ?? null };
}

export async function processRecordingWebhooks(db: Db) {
    const result = { delivered: 0, retried: 0, failed: 0 };
    if (!recordingWebhooksSupported()) return result;
    await materializeRecordingWebhooks(db);
    const deliveries = db.collection<WebhookDelivery>(RECORDING_WEBHOOK_DELIVERIES);
    const deadline = Date.now() + PROCESSING_WINDOW_MS;
    const sendDue = async () => {
        for (let index = 0; index < DELIVERIES_PER_WORKER && Date.now() < deadline; index++) {
            const now = new Date();
            const lease = { token: randomUUID(), until: new Date(now.getTime() + LEASE_MS) };
            const delivery = await deliveries.findOneAndUpdate({ state: 'pending', expiresAt: { $gt: now }, nextAttemptAt: { $lte: now },
                $or: [{ lease: { $exists: false } }, { 'lease.until': { $lte: now } }],
            }, { $set: { lease } }, { sort: { nextAttemptAt: 1, _id: 1 }, returnDocument: 'after' });
            if (!delivery) break;
            const fence = { _id: delivery._id, 'lease.token': lease.token };
            if (delivery.event.type === 'recording.deleted' && await db.collection<Recording>(Collections.RECORDINGS).findOne({
                _id: new ObjectId(delivery.event.recordingId), authSubject: delivery.owner,
            }, { projection: { _id: 1 } })) {
                await deliveries.updateOne(fence, { $set: { nextAttemptAt: new Date(Date.now() + 60_000) }, $unset: { lease: '' } });
                continue;
            }
            const attempt = await webhookDeliveryAttempt(db, delivery);
            const previous = delivery.attemptsSinceReplay ?? delivery.attempts;
            const delay = attempt.retry ? RETRY_MS[previous] : undefined;
            const state = delay ? 'pending' : attempt.code === 'delivered' ? 'delivered' : 'failed';
            await deliveries.updateOne(fence, { $set: {
                state, lastAttemptAt: now, lastOutcome: attempt.code, attemptsSinceReplay: previous + 1,
                ...(delay ? { nextAttemptAt: new Date(Date.now() + delay) } : {}), ...(attempt.status ? { lastHttpStatus: attempt.status } : {}),
            }, $inc: { attempts: 1 }, $unset: { lease: '', ...(!attempt.status ? { lastHttpStatus: '' } : {}) } });
            result[state === 'pending' ? 'retried' : state]++;
        }
    };
    await Promise.all(Array.from({ length: DELIVERY_WORKERS }, sendDue));
    return result;
}

import { randomUUID } from 'node:crypto';
import { ObjectId, MongoServerError, type Db } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { Recording } from '@/lib/db/types';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import type { InitializationIndexGroup } from '@/lib/db/index-definitions';
import { billingEnabled } from '@/lib/config';
import { processingCeilings, type ProcessingCeilings } from '@/lib/processing-capacity.mjs';

export const PROCESSING_COORDINATOR = 'processing_coordinator';
export const PROCESSING_LEASE_MS = 10 * 60_000;
export const PROVIDER_WAIT_MS = 24 * 60 * 60_000;
export const PROCESSING_INDEX_GROUPS: InitializationIndexGroup[] = [{ collection: 'recordings', indexes: [
    { key: { 'processingLease.jobId': 1 }, name: 'recording_processing_lease', partialFilterExpression: { 'processingLease.jobId': { $type: 'string' } } },
    { key: { 'processingLease.reviewAt': 1, _id: 1 }, name: 'recording_processing_review', partialFilterExpression: { 'processingLease.reviewAt': { $type: 'date' } } },
] }, { collection: 'integration_jobs', indexes: [
    { key: { state: 1, owner: 1, readyAt: 1, createdAt: 1, _id: 1 }, name: 'processing_owner_ready' },
    { key: { attemptId: 1, owner: 1, recordingId: 1 }, name: 'processing_attempt_owner', partialFilterExpression: { attemptId: { $type: 'string' } } },
] }, { collection: 'transcription_batches', indexes: [
    { key: { owner: 1, status: 1, _id: 1 }, name: 'processing_owner_batch_status' },
    { key: { status: 1, materialized: 1, materializedAt: 1, _id: 1 }, name: 'processing_batch_materialization' },
    { key: { status: 1, reconciledAt: 1, _id: 1 }, name: 'processing_batch_reconciliation' },
] }, { collection: 'billing_provider_attempts', indexes: [
    { key: { provider: 1, 'receipt.sourceAttemptId': 1 }, name: 'processing_provider_callback' },
] }, { collection: 'soniox_callback_inbox', indexes: [
    { key: { state: 1, nextAttemptAt: 1, _id: 1 }, name: 'soniox_callback_next_attempt' },
    { key: { state: 1, leaseUntil: 1 }, name: 'soniox_callback_stale_lease' },
    { key: { state: 1, deleteProviderResultAt: 1, _id: 1 }, name: 'soniox_callback_cleanup' },
    { key: { createdAt: 1 }, name: 'soniox_callback_history', expireAfterSeconds: 90 * 24 * 60 * 60 },
] }];
export interface ProcessingLimits { active: number; asyncGlobal: number; asyncPerProvider: number; asyncPerOwner: number }
export const DEFAULT_PROCESSING_LIMITS: ProcessingLimits = { active: 2, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 };
export interface ProcessingIdentity { jobId: string; attemptId: string; slotId?: number }
export interface ProcessingSlot extends ProcessingIdentity {
    slotId: number; owner: string; recordingId: string; token: string; until: Date;
    state: 'reserved' | 'running' | 'quarantined'; paidStarted?: boolean; asyncProvider?: string;
    audioAdmissionPhase?: 'reserving' | 'submitting';
    searchIndex?: true;
}
export interface ProviderWait extends ProcessingIdentity {
    owner: string; recordingId: string; provider: string; state: 'reserved' | 'submitted' | 'unknown'; until: Date;
}
export interface ProcessingCoordinator {
    _id: string; version: 2; revision: number; limits: ProcessingLimits; slots: ProcessingSlot[]; waits: ProviderWait[]; lastOwner?: string;
    lastDispatchedAttempt?: string;
    lastDispatchedSearchIndex?: boolean;
}
const same = (left: ProcessingIdentity, right: ProcessingIdentity) => left.jobId === right.jobId && left.attemptId === right.attemptId;
const currentCeilings = () => processingCeilings(billingEnabled());

function slotUsesCapacity(slot: ProcessingSlot) {
    return slot.state !== 'quarantined';
}

export function providerWaitUsesCapacity(wait: ProviderWait, now: Date) {
    return wait.state !== 'unknown' || wait.until > now;
}

export function providerHasCapacity(waits: ProviderWait[], limits: ProcessingLimits, provider: string, owner: string, now = new Date()) {
    const active = waits.filter(wait => providerWaitUsesCapacity(wait, now));
    return active.length < limits.asyncGlobal && active.filter(wait => wait.provider === provider).length < limits.asyncPerProvider
        && active.filter(wait => wait.owner === owner).length < limits.asyncPerOwner;
}

function effectiveLimits(limits: ProcessingLimits, ceilings: ProcessingCeilings): ProcessingLimits {
    return { active: Math.min(limits.active, ceilings.active), asyncGlobal: Math.min(limits.asyncGlobal, ceilings.async),
        asyncPerProvider: Math.min(limits.asyncPerProvider, ceilings.async), asyncPerOwner: Math.min(limits.asyncPerOwner, ceilings.async) };
}

async function readStoredCoordinator(db: Db): Promise<ProcessingCoordinator> {
    const rows = db.collection<ProcessingCoordinator>(PROCESSING_COORDINATOR);
    let saved = await rows.findOne({ _id: 'pool' });
    if (!saved) {
        const limits = effectiveLimits(DEFAULT_PROCESSING_LIMITS, currentCeilings());
        try { await rows.updateOne({ _id: 'pool' }, { $setOnInsert: { version: 2, revision: 0, limits, slots: [], waits: [] } }, { upsert: true }); }
        catch (error) { if (!(error instanceof MongoServerError) || error.code !== 11000) throw error; }
        saved = await rows.findOne({ _id: 'pool' });
    }
    if (!saved || saved.version !== 2) throw new Error('The processing coordinator requires a compatible worker.');
    return saved;
}

export async function readProcessingCoordinator(db: Db) {
    const saved = await readStoredCoordinator(db);
    const ceilings = currentCeilings();
    const now = new Date();
    return { ...saved, configuredLimits: saved.limits, limits: effectiveLimits(saved.limits, ceilings), ceilings,
        activeCount: saved.slots.filter(slotUsesCapacity).length, providerWaitCount: saved.waits.filter(wait => providerWaitUsesCapacity(wait, now)).length };
}

/** All capacity decisions commit in one document: no transactions or approximate counters. */
export async function mutateProcessingCoordinator<T>(db: Db, update: (current: ProcessingCoordinator) => { next: ProcessingCoordinator; result: T } | undefined): Promise<T | undefined> {
    for (let attempt = 0; attempt < 30; attempt++) {
        const current = await readStoredCoordinator(db), change = update(current);
        if (!change) return;
        const { _id: _ignored, ...next } = change.next;
        const saved = await db.collection<ProcessingCoordinator>(PROCESSING_COORDINATOR).updateOne({ _id: current._id, revision: current.revision }, { $set: { ...next, revision: current.revision + 1 } });
        if (saved.matchedCount) return change.result;
    }
    throw new Error('The processing queue changed repeatedly. Retry shortly.');
}
export async function updateProcessingLimits(changes: Partial<ProcessingLimits>, db: Db): Promise<void> {
    const ceilings = currentCeilings();
    for (const [key, value] of Object.entries(changes)) {
        if (!Number.isInteger(value) || value < 1 || value > (key === 'active' ? ceilings.active : ceilings.async)) {
            throw new Error(`Use 1–${ceilings.active} active jobs and 1–${ceilings.async} outstanding provider jobs.`);
        }
    }
    await mutateProcessingCoordinator(db, current => ({ next: { ...current, limits: { ...current.limits, ...changes } }, result: true }));
}
export async function reserveProcessingSlot(db: Db, input: { owner: string; recordingId: string; jobId: string; attemptId: string;
    asyncProvider?: string; searchIndex?: true; expectedLastDispatch?: string | null }): Promise<ProcessingSlot | undefined> {
    const { expectedLastDispatch, ...identity } = input;
    const ceilings = currentCeilings();
    return mutateProcessingCoordinator(db, current => {
        if (expectedLastDispatch !== undefined && (current.lastDispatchedAttempt ?? null) !== expectedLastDispatch) return;
        const limits = effectiveLimits(current.limits, ceilings);
        const active = current.slots.filter(slotUsesCapacity);
        if (active.length >= limits.active || current.slots.some(slot => slot.recordingId === input.recordingId || slot.jobId === input.jobId)
            || current.waits.some(wait => wait.recordingId === input.recordingId || wait.jobId === input.jobId)) return;
        if (input.asyncProvider && !providerHasCapacity(current.waits, limits, input.asyncProvider, input.owner)) return;
        const occupied = new Set(active.map(slot => slot.slotId));
        let slotId = 0;
        while (occupied.has(slotId)) slotId++;
        const slot: ProcessingSlot = { ...identity, slotId, token: randomUUID(), state: 'reserved', until: new Date(Date.now() + PROCESSING_LEASE_MS) };
        const waits = input.asyncProvider ? [...current.waits, { jobId: input.jobId, attemptId: input.attemptId, owner: input.owner, recordingId: input.recordingId,
            provider: input.asyncProvider, state: 'reserved' as const, until: new Date(Date.now() + PROVIDER_WAIT_MS) }] : current.waits;
        return { next: { ...current, slots: [...current.slots, slot], waits, lastOwner: input.owner,
            lastDispatchedAttempt: slot.attemptId, lastDispatchedSearchIndex: Boolean(slot.searchIndex) }, result: slot };
    });
}
export async function renewProcessingSlot(db: Db, execution: ProcessingIdentity, paidStarted = false): Promise<boolean> {
    return Boolean(await mutateProcessingCoordinator(db, current => {
        const slot = current.slots.find(item => same(item, execution));
        if (!slot || slot.state === 'quarantined') return;
        return { next: { ...current, slots: current.slots.map(item => same(item, execution) ? { ...item, state: 'running', paidStarted: item.paidStarted || paidStarted, until: new Date(Date.now() + PROCESSING_LEASE_MS) } : item) }, result: true };
    }));
}
/** Fence the retail hold before admission and the provider request before dispatch. */
export async function advanceAudioAdmissionPhase(db: Db, execution: ProcessingIdentity, phase: NonNullable<ProcessingSlot['audioAdmissionPhase']>): Promise<boolean> {
    return Boolean(await mutateProcessingCoordinator(db, current => {
        const slot = current.slots.find(item => same(item, execution));
        const previous = phase === 'reserving' ? undefined : 'reserving';
        if (!slot || slot.state !== 'running' || slot.until <= new Date() || slot.audioAdmissionPhase !== previous) return;
        return { next: { ...current, slots: current.slots.map(item => same(item, execution) ? { ...item, audioAdmissionPhase: phase } : item) }, result: true };
    }));
}
export async function releaseProcessingSlot(db: Db, execution: ProcessingIdentity, releaseWait = false): Promise<void> {
    await mutateProcessingCoordinator(db, current => ({ next: { ...current, slots: current.slots.filter(item => !same(item, execution)),
        waits: releaseWait ? current.waits.filter(item => !same(item, execution)) : current.waits }, result: true }));
}
export async function settleProviderWait(db: Db, execution: ProcessingIdentity): Promise<void> {
    await mutateProcessingCoordinator(db, current => ({ next: { ...current, waits: current.waits.filter(item => !same(item, execution)) }, result: true }));
}
export async function settleRemovedProcessing(db: Db, owner: string, recordingId: string, attemptId: string | undefined): Promise<void> {
    if (!attemptId) return;
    const matches = (item: ProcessingSlot | ProviderWait) => item.owner === owner && item.recordingId === recordingId && item.attemptId === attemptId;
    await mutateProcessingCoordinator(db, current => ({ next: { ...current, slots: current.slots.filter(item => !matches(item)), waits: current.waits.filter(item => !matches(item)) }, result: true }));
}
export async function markProviderWait(db: Db, execution: ProcessingIdentity, state: 'submitted' | 'unknown'): Promise<void> {
    await mutateProcessingCoordinator(db, current => ({ next: { ...current, waits: current.waits.map(item => same(item, execution) ? { ...item, state } : item) }, result: true }));
}
export async function quarantineProcessingSlot(db: Db, execution: ProcessingIdentity): Promise<void> {
    await mutateProcessingCoordinator(db, current => ({ next: { ...current, slots: current.slots.map(item => same(item, execution) ? { ...item, state: 'quarantined' } : item) }, result: true }));
}
/** Fence an unsubmitted attempt even if the worker reported failure before its lease expired. */
export async function quarantineUnsubmittedAudio(db: Db, execution: ProcessingIdentity): Promise<ProcessingSlot | undefined> {
    return mutateProcessingCoordinator(db, current => {
        const slot = current.slots.find(item => same(item, execution));
        if (slot?.audioAdmissionPhase !== 'reserving') return;
        const claimed: ProcessingSlot = { ...slot, state: 'quarantined' };
        return { next: { ...current, slots: current.slots.map(item => same(item, execution) ? claimed : item) }, result: claimed };
    });
}
/** Fence activation/heartbeats before recovery reasons about an expired lease. */
export async function claimExpiredProcessingSlot(db: Db, observed: ProcessingSlot): Promise<ProcessingSlot | undefined> {
    return mutateProcessingCoordinator(db, current => {
        const slot = current.slots.find(item => same(item, observed) && item.slotId === observed.slotId);
        if (!slot || slot.state === 'quarantined' || slot.until > new Date() || slot.until.getTime() !== observed.until.getTime()
            || Boolean(slot.paidStarted) !== Boolean(observed.paidStarted) || slot.audioAdmissionPhase !== observed.audioAdmissionPhase) return;
        const claimed: ProcessingSlot = { ...slot, state: 'quarantined' };
        return { next: { ...current, slots: current.slots.map(item => same(item, slot) ? claimed : item) }, result: claimed };
    });
}
export async function ownsProcessingSlot(db: Db, execution: ProcessingIdentity): Promise<boolean> {
    const current = await readProcessingCoordinator(db);
    return current.slots.some(slot => same(slot, execution) && slot.state !== 'quarantined' && slot.until > new Date());
}
export async function acquireRecordingProcessingLease(db: Db, owner: string, id: string, slot: ProcessingSlot, previousAttemptId?: string): Promise<boolean> {
    const rows = db.collection<Recording>(Collections.RECORDINGS), recording = await rows.findOne({ _id: new ObjectId(id), authSubject: owner });
    if (!recording || recording.apiDeletion) return false;
    const lease = recording.processingLease;
    if (lease && !(lease.kind === 'edit' && lease.until <= new Date()) && !(lease.kind === 'processing' && lease.jobId === slot.jobId && lease.attemptId === previousAttemptId)) return false;
    const result = await rows.updateOne({ _id: recording._id, authSubject: owner, updatedAt: recording.updatedAt, apiDeletion: { $exists: false },
        ...(lease ? { 'processingLease.token': lease.token } : { processingLease: { $exists: false } }) }, { $set: { processingLease: {
            token: slot.token, kind: 'processing', jobId: slot.jobId, attemptId: slot.attemptId, until: slot.until,
            ...(recording.fullTranscript ? { transcriptRevision: transcriptRevision(recording.fullTranscript) } : {}),
        } } });
    return Boolean(result.matchedCount);
}
export async function releaseRecordingProcessingLease(db: Db, owner: string, id: string, execution: ProcessingIdentity): Promise<void> {
    await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: new ObjectId(id), authSubject: owner, 'processingLease.kind': 'processing',
        'processingLease.jobId': execution.jobId, 'processingLease.attemptId': execution.attemptId }, { $unset: { processingLease: '' } });
}

/** Keep the exact recording fenced for review after the execution and provider-wait windows close. */
export async function parkProcessingReview(db: Db, execution: ProcessingIdentity & { owner: string; recordingId: string }) {
    const saved = await db.collection<Recording>(Collections.RECORDINGS).updateOne({
        _id: new ObjectId(execution.recordingId), authSubject: execution.owner, 'processingLease.kind': 'processing',
        'processingLease.jobId': execution.jobId, 'processingLease.attemptId': execution.attemptId, 'processingLease.reviewAt': { $exists: false },
    }, { $set: { 'processingLease.reviewAt': new Date() } });
    return Boolean(saved.matchedCount || await db.collection<Recording>(Collections.RECORDINGS).findOne({
        _id: new ObjectId(execution.recordingId), authSubject: execution.owner, 'processingLease.kind': 'processing',
        'processingLease.jobId': execution.jobId, 'processingLease.attemptId': execution.attemptId, 'processingLease.reviewAt': { $type: 'date' },
    }, { projection: { _id: 1 } }));
}
export async function assertProcessingLease(owner: string, id: string, execution: ProcessingIdentity, database?: Db): Promise<void> {
    const db = database || await getMongoDb();
    if (!await ownsProcessingSlot(db, execution)) throw new Error('This processing attempt no longer owns an execution slot.');
    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(id), authSubject: owner });
    if (!recording || (execution.slotId !== undefined || recording.processingLease) && (recording.processingLease?.kind !== 'processing' || recording.processingLease.jobId !== execution.jobId || recording.processingLease.attemptId !== execution.attemptId)) throw new Error('This processing attempt no longer owns the recording.');
}
/** The editor and worker activation contend on this same single-recording CAS. */
export async function acquireRecordingMutationLease(owner: string, id: string, expectedRevision: string, database?: Db): Promise<string> {
    const db = database || await getMongoDb(), rows = db.collection<Recording>(Collections.RECORDINGS);
    const recording = await rows.findOne({ _id: new ObjectId(id), authSubject: owner });
    if (!recording?.fullTranscript || transcriptRevision(recording.fullTranscript) !== expectedRevision) throw new Error('The transcript changed. Reload before saving.');
    if (recording.transcriptionStatus !== 'completed' || recording.transcriptionEnrichmentPending || recording.transcriptionQueuedJobId ||
        recording.processingLease && !(recording.processingLease.kind === 'edit' && recording.processingLease.until <= new Date())) throw new Error('Finish or review processing before editing this transcript.');
    const token = randomUUID();
    const result = await rows.updateOne({ _id: recording._id, authSubject: owner, updatedAt: recording.updatedAt,
        ...(recording.processingLease ? { 'processingLease.token': recording.processingLease.token } : { processingLease: { $exists: false } }) },
    { $set: { processingLease: { token, kind: 'edit', until: new Date(Date.now() + 60_000), transcriptRevision: expectedRevision } } });
    if (!result.matchedCount) throw new Error('Processing or another edit started. Reload before saving.');
    return token;
}
export async function releaseRecordingMutationLease(owner: string, id: string, token: string, database?: Db): Promise<void> {
    const db = database || await getMongoDb();
    await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: new ObjectId(id), authSubject: owner, 'processingLease.kind': 'edit', 'processingLease.token': token }, { $unset: { processingLease: '' } });
}

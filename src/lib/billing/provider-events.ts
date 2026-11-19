import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Db, Filter } from 'mongodb';
import { assertProviderReference, PaymentProviderError, type PaymentProviderAdapter, type ProviderEvent,
    type ProviderScope, type ReversalCandidate, type VerifyWebhookRequest } from './providers/contract';

interface InboxRow {
    _id: string;
    event: ProviderEvent;
    status: 'pending' | 'processing' | 'processed' | 'needs_review';
    attempts: number;
    attemptsBeforeReplay?: number;
    receivedAt: Date;
    nextAttemptAt: Date;
    lease?: { token: string; until: Date };
    completedAt?: Date;
    discoveryPartition?: string;
    lastFailure?: InboxFailure;
    replayAudit?: {
        at: Date;
        operator: string;
        caseId: string;
        reviewToken: string;
        priorAttempts: number;
        priorFailure?: InboxFailure;
    }[];
}

interface InboxFailure {
    at: Date;
    reason: 'retry_limit_exceeded' | 'adapter_unavailable' | 'reconciliation_failed';
}

interface InboxScope extends ProviderScope {
    discoveryPartition?: string;
}

const COLLECTION = 'billing_provider_event_inbox';
const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
const LEASE_MS = 2 * 60_000;
const indexes = new WeakMap<Db, Promise<string[]>>();
const inbox = (db: Db) => db.collection<InboxRow>(COLLECTION);
const clock = (deps: { now?: () => Date }) => deps.now?.() ?? new Date();
const rowKey = /^[a-f\d]{64}$/;
const operatorLabel = /^[\w./:-]{1,128}$/;

function sameScope(left: ProviderScope, right: ProviderScope) {
    return left.provider === right.provider && left.merchantAccount === right.merchantAccount && left.environment === right.environment;
}

function validScopeId(id: string) {
    return typeof id === 'string' && id.length > 0 && id.length <= 200 && id.trim() === id && !/\p{Cc}/u.test(id);
}

function scopeFilter(scope: InboxScope): Filter<InboxRow> {
    if (!validScopeId(scope.provider) || !validScopeId(scope.merchantAccount)
        || !['test', 'live'].includes(scope.environment)
        || scope.discoveryPartition !== undefined && !validScopeId(scope.discoveryPartition)) {
        throw new PaymentProviderError('invalid_request', 'Specify the exact provider, merchant, mode, and discovery partition, if applicable.');
    }
    return { 'event.provider': scope.provider, 'event.merchantAccount': scope.merchantAccount, 'event.environment': scope.environment,
        discoveryPartition: scope.discoveryPartition ?? { $exists: false } };
}

function inboxReviewToken(row: InboxRow) {
    return createHash('sha256').update(JSON.stringify([row._id, row.event, row.status, row.attempts, row.attemptsBeforeReplay,
        row.receivedAt, row.nextAttemptAt, row.lastFailure, row.discoveryPartition])).digest('hex');
}

/** Read due and exhausted deliveries without disclosing stored event details. */
export async function reportStuckProviderEvents(db: Db, scope: InboxScope,
    options: { now?: Date; minimumAgeMinutes?: number; limit?: number; rowId?: string } = {}) {
    const now = options.now ?? new Date();
    const age = options.minimumAgeMinutes ?? 60, limit = options.limit ?? 40;
    const older = new Date(now.valueOf() - age * 60_000);
    if (!Number.isSafeInteger(age) || age < 0 || !Number.isFinite(older.valueOf())
        || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
        || options.rowId !== undefined && !rowKey.test(options.rowId)) {
        throw new PaymentProviderError('invalid_request', 'Invalid inbox report age, limit, or row ID.');
    }
    const rows = await inbox(db).find({
        ...scopeFilter(scope),
        ...(options.rowId ? { _id: options.rowId } : {}),
        $or: [
            { status: 'needs_review' },
            { status: 'pending', receivedAt: { $lte: older }, nextAttemptAt: { $lte: now } },
            { status: 'processing', receivedAt: { $lte: older }, 'lease.until': { $lte: now } },
        ],
    }).sort({ receivedAt: 1, _id: 1 }).limit(limit).toArray();
    return rows.map(row => ({
        rowId: row._id, status: row.status, attempts: row.attempts, cycleAttempts: row.attempts - (row.attemptsBeforeReplay ?? 0),
        replays: row.replayAudit?.length ?? 0, receivedAt: row.receivedAt, nextAttemptAt: row.nextAttemptAt,
        ...(row.lease ? { leaseUntil: row.lease.until } : {}),
        ...(row.lastFailure ? { lastFailure: { at: row.lastFailure.at, reason: row.lastFailure.reason } } : {}),
        ...(row.status === 'needs_review' && !row.lease ? { reviewToken: inboxReviewToken(row) } : {}),
    }));
}

/** Approve another bounded retry cycle for one exact review. The normal worker reconciles the event. */
export async function requeueReviewedProviderEvent(db: Db, scope: InboxScope, input: {
    rowId: string; expectedReview: string; operator: string; caseId: string;
}, now = new Date()): Promise<boolean> {
    if (!rowKey.test(input.rowId) || !rowKey.test(input.expectedReview) || !operatorLabel.test(input.operator)
        || !operatorLabel.test(input.caseId) || !Number.isFinite(now.valueOf())) {
        throw new PaymentProviderError('invalid_request', 'Specify the reviewed row, review token, operator, and case ID.');
    }
    const collection = inbox(db);
    const pendingReview = { ...scopeFilter(scope), _id: input.rowId, status: 'needs_review' as const, lease: { $exists: false } };
    const row = await collection.findOne(pendingReview);
    if (!row || inboxReviewToken(row) !== input.expectedReview) return false;
    const result = await collection.updateOne({
        ...pendingReview, event: row.event, receivedAt: row.receivedAt, nextAttemptAt: row.nextAttemptAt, attempts: row.attempts,
        attemptsBeforeReplay: row.attemptsBeforeReplay ?? { $exists: false }, lastFailure: row.lastFailure ?? { $exists: false },
    }, {
        $set: { status: 'pending', nextAttemptAt: now, attemptsBeforeReplay: row.attempts },
        $push: { replayAudit: { at: now, operator: input.operator, caseId: input.caseId, reviewToken: input.expectedReview,
            priorAttempts: row.attempts, ...(row.lastFailure ? { priorFailure: row.lastFailure } : {}) } },
    });
    return result.matchedCount === 1;
}

async function ensureIndexes(db: Db) {
    const index = indexes.get(db) ?? inbox(db).createIndexes([
        { key: { status: 1, nextAttemptAt: 1, receivedAt: 1 } },
        { key: { status: 1, 'lease.until': 1, receivedAt: 1 } },
    ]);
    indexes.set(db, index);
    try { await index; }
    catch (error) { indexes.delete(db); throw error; }
}

/** Verify the original signed bytes and keep only normalized reconciliation hints. */
export async function acceptProviderEvent(input: VerifyWebhookRequest, deps: { db: Db; adapter: PaymentProviderAdapter; now?: () => Date }): Promise<ProviderEvent> {
    const event = await deps.adapter.verifyWebhook(input);
    if (!event.eventId.trim() || !sameScope(event, deps.adapter.scope)
        || (event.resource && !sameScope(event.resource, deps.adapter.scope))
        || (event.relatedPayment && !sameScope(event.relatedPayment, deps.adapter.scope))) {
        throw new PaymentProviderError('invalid_webhook', 'The event does not match the selected provider account.');
    }
    await enqueue(deps, event);
    return event;
}

/** Durable hint from authenticated provider list reads. The worker still verifies ownership and the original payment. */
export async function enqueueProviderReversalCandidate(
    candidate: ReversalCandidate,
    deps: { db: Db; adapter: PaymentProviderAdapter; now?: () => Date },
) {
    const { adapter } = deps;
    const partition = adapter.reversalHistory?.partition;
    const { reference, payment, createdAt } = candidate;
    if (!partition?.trim() || !['refund', 'dispute'].includes(reference.kind) || !Number.isFinite(Date.parse(createdAt))) {
        throw new PaymentProviderError('invalid_response', 'Invalid provider reversal candidate.');
    }
    assertProviderReference(adapter.scope, reference.kind, reference);
    assertProviderReference(adapter.scope, 'payment', payment);
    return enqueue(deps, {
        ...adapter.scope, eventId: `discovery:${reference.kind}:${reference.id}`, occurredAt: new Date(createdAt).toISOString(),
        resource: reference, relatedPayment: payment,
    }, partition);
}

async function enqueue(deps: { db: Db; now?: () => Date }, event: ProviderEvent, discoveryPartition?: string) {
    const identity = [event.provider, event.merchantAccount, event.environment, event.eventId];
    if (discoveryPartition) identity.push(discoveryPartition);
    const _id = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const now = clock(deps);
    try {
        await inbox(deps.db).insertOne({ _id, event, status: 'pending', attempts: 0, receivedAt: now, nextAttemptAt: now,
            ...(discoveryPartition ? { discoveryPartition } : {}) });
        return true;
    }
    catch (error) {
        if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 11000) throw error;
        const existing = await inbox(deps.db).findOne({ _id });
        const comparableEvent = { ...event };
        // Older inbox rows normalized the same event without its original name.
        if (!existing?.event.providerEventType) delete comparableEvent.providerEventType;
        if (!existing || existing.discoveryPartition !== discoveryPartition || !isDeepStrictEqual(existing.event, comparableEvent)) {
            throw new PaymentProviderError(discoveryPartition ? 'invalid_response' : 'invalid_webhook', 'The provider event conflicts with the saved delivery.');
        }
        return false;
    }
}

export async function processProviderEvents(deps: {
    db: Db;
    resolveAdapter: (scope: ProviderScope) => PaymentProviderAdapter | null | Promise<PaymentProviderAdapter | null>;
    reconcile: (event: ProviderEvent, adapter: PaymentProviderAdapter, discoveryPartition?: string) => Promise<void>;
    scope?: ProviderScope;
    discoveryPartition?: string;
    now?: () => Date;
}, limit = 10) {
    const result = { processed: 0, retried: 0, review: 0 };
    const max = Math.min(Math.max(Math.trunc(limit) || 0, 0), 20);
    if (!max) return result;
    await ensureIndexes(deps.db);
    const startedAt = clock(deps).getTime(), collection = inbox(deps.db);
    for (let i = 0; i < max; i++) {
        const now = clock(deps);
        if (now.getTime() - startedAt > 45_000) break;
        const lease = { token: randomUUID(), until: new Date(now.getTime() + LEASE_MS) };
        const scope = deps.scope;
        const row = await collection.findOneAndUpdate({
            ...(scope ? { 'event.provider': scope.provider, 'event.merchantAccount': scope.merchantAccount, 'event.environment': scope.environment } : {}),
            ...(deps.discoveryPartition
                ? { $and: [{ $or: [{ discoveryPartition: deps.discoveryPartition }, { discoveryPartition: { $exists: false } }] }] }
                : { discoveryPartition: { $exists: false } }),
            $or: [
                { status: 'pending', nextAttemptAt: { $lte: now } },
                { status: 'processing', 'lease.until': { $lte: now } },
            ],
        }, { $inc: { attempts: 1 }, $set: { lease, status: 'processing' } }, {
            // A backlog of historical discoveries should not delay a new payment webhook.
            sort: { discoveryPartition: 1, nextAttemptAt: 1, receivedAt: 1 }, returnDocument: 'after',
        });
        if (!row) break;
        const fence = { _id: row._id, status: 'processing' as const, 'lease.token': lease.token };
        const attempt = row.attempts - (row.attemptsBeforeReplay ?? 0);
        let reason: InboxFailure['reason'] = 'retry_limit_exceeded';
        try {
            if (attempt > RETRY_MS.length + 1) throw new Error('The event exceeded its retry limit.');
            if (row.event.resource || row.event.relatedPayment) {
                reason = 'adapter_unavailable';
                const adapter = await deps.resolveAdapter(row.event);
                if (!adapter || !sameScope(row.event, adapter.scope)) throw new Error('The saved provider account is unavailable.');
                reason = 'reconciliation_failed';
                await deps.reconcile(row.event, adapter, row.discoveryPartition);
            }
            if ((await collection.updateOne(fence, { $set: { status: 'processed', completedAt: clock(deps) }, $unset: { lease: '' } })).matchedCount) {
                result.processed++;
            }
        } catch {
            const failedAt = clock(deps);
            const lastFailure = { at: failedAt, reason };
            const delay = RETRY_MS[attempt - 1];
            if (delay === undefined) {
                if ((await collection.updateOne(fence, { $set: { status: 'needs_review', lastFailure }, $unset: { lease: '' } })).matchedCount) result.review++;
            } else {
                const nextAttemptAt = new Date(failedAt.getTime() + delay);
                if ((await collection.updateOne(fence, { $set: { status: 'pending', nextAttemptAt, lastFailure }, $unset: { lease: '' } })).matchedCount) result.retried++;
            }
        }
    }
    return result;
}

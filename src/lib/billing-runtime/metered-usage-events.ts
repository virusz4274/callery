import { createHash, randomUUID } from 'node:crypto';
import type { AnyBulkWriteOperation, Db, Filter, ObjectId } from 'mongodb';
import { NATIVE_USAGE_EVENT_NAMES, PaymentProviderError, type ExternalReference, type NativeUsageEvent, type PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import { Collections } from '@/lib/mongodb';

export const METERED_USAGE_EVENTS = 'billing_metered_usage_events';

const MAX_EVENT_AGE_MS = 60 * 60_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const DELIVERY_LEASE_MS = 2 * 60_000;
const DELIVERY_BUDGET_MS = 30_000;
const LOOKUP_CONCURRENCY = 4;
const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];

export interface MeteredUsageEventIntent extends NativeUsageEvent {
    subject: string;
    contractId: string;
    sourceId: string;
    reviewReason?: 'metered_contract_changed';
}

interface MeteredUsageJournal {
    meteredUsageEvents?: Record<string, MeteredUsageEventIntent>;
    meteredUsagePendingAt?: Date;
}

type ReviewReason = 'ingestion_window_elapsed' | 'invalid_timestamp' | 'provider_rejected' | 'conflicting_provider_event' | 'unconfirmed_delivery'
    | NonNullable<MeteredUsageEventIntent['reviewReason']>;
type DeliveryOutcome = 'delivered' | 'retry' | 'defer' | ReviewReason;
type UsageAdapter = Pick<PaymentProviderAdapter, 'scope' | 'usage'>;
type UsageApi = NonNullable<UsageAdapter['usage']>;

interface DeliveryRow {
    _id: string;
    event: MeteredUsageEventIntent;
    state: 'pending' | 'delivering' | 'delivered' | 'needs_review';
    attempts: number;
    nextAttemptAt: Date;
    leaseToken?: string;
    deliveredAt?: Date;
    review?: { reason: ReviewReason; at: Date };
}

interface AccountJournalRow {
    _id: ObjectId;
    authSubject: string;
    billingAccount: MeteredUsageJournal & { revision: number };
}

function sameEvent(expected: NativeUsageEvent, observed: NativeUsageEvent) {
    return observed.eventId === expected.eventId && observed.eventName === expected.eventName
        && observed.customer.kind === expected.customer.kind && observed.customer.id === expected.customer.id
        && observed.customer.provider === expected.customer.provider && observed.customer.merchantAccount === expected.customer.merchantAccount
        && observed.customer.environment === expected.customer.environment && observed.quantity === expected.quantity
        && Date.parse(observed.timestamp) === Date.parse(expected.timestamp);
}

/** Write alongside the source accounting mutation, under the same account revision fence. */
export function recordMeteredUsage(account: MeteredUsageJournal,
    target: { subject: string; customer: ExternalReference<'customer'>; contractId: string },
    input: { sourceId: string; kind: keyof typeof NATIVE_USAGE_EVENT_NAMES; quantity: number; occurredAt: Date; reviewReason?: MeteredUsageEventIntent['reviewReason'] }): void {
    if (input.quantity === 0) return;
    const { subject, contractId } = target;
    const { provider, merchantAccount, environment, kind, id } = target.customer;
    if (provider !== 'dodo' || kind !== 'customer' || !subject || !contractId || !merchantAccount || !id
        || !['test', 'live'].includes(environment) || !input.sourceId || !Number.isSafeInteger(input.quantity)
        || input.quantity < 0 || !Number.isFinite(input.occurredAt.valueOf())) {
        throw new Error('Invalid metered usage evidence.');
    }
    const eventId = createHash('sha256').update(JSON.stringify([provider, merchantAccount, environment, subject, contractId, input.kind, input.sourceId])).digest('hex');
    const intent: MeteredUsageEventIntent = {
        subject, contractId, sourceId: input.sourceId, eventId,
        customer: { provider, merchantAccount, environment, kind, id }, eventName: NATIVE_USAGE_EVENT_NAMES[input.kind],
        timestamp: input.occurredAt.toISOString(), quantity: input.quantity, ...(input.reviewReason ? { reviewReason: input.reviewReason } : {}),
    };
    const events = account.meteredUsageEvents ??= {};
    const previous = events[eventId];
    if (previous && (!sameEvent(previous, intent) || previous.reviewReason !== intent.reviewReason)) {
        throw new Error('Metered usage changed after it was recorded.');
    }
    if (!previous) events[eventId] = intent;
    if (!account.meteredUsagePendingAt || input.occurredAt < account.meteredUsagePendingAt) {
        account.meteredUsagePendingAt = input.occurredAt;
    }
}

/** Copy to the delivery collection before clearing the account journal. Either step is safe to retry. */
export async function publishMeteredUsageEvents(db: Db, options: { now?: Date; limit?: number } = {}) {
    const { now = new Date(), limit = 20 } = options;
    const max = Math.max(1, Math.min(Math.trunc(limit) || 1, 50));
    const delivery = db.collection<DeliveryRow>(METERED_USAGE_EVENTS);
    const result = { published: 0, failed: 0, more: false };
    for (const name of [Collections.USERS, Collections.BILLING_DELETED_ACCOUNTS]) {
        const accounts = db.collection<AccountJournalRow>(name);
        const rows = await accounts.find({ 'billingAccount.meteredUsagePendingAt': { $type: 'date' } }, {
            projection: { authSubject: 1, 'billingAccount.revision': 1, 'billingAccount.meteredUsageEvents': 1 },
        }).sort({ 'billingAccount.meteredUsagePendingAt': 1, _id: 1 }).limit(max + 1).toArray();
        if (rows.length > max) result.more = true;
        for (const row of rows.slice(0, max)) {
            const intents = Object.values(row.billingAccount.meteredUsageEvents ?? {}).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
            const copied = intents.slice(0, 20), remaining = intents.slice(copied.length);
            if (remaining.length) result.more = true;
            try {
                if (copied.some(event => event.subject !== row.authSubject || !/^[a-f\d]{64}$/.test(event.eventId))) {
                    throw new Error('Metered usage journal owner mismatch.');
                }
                if (copied.length) {
                    await delivery.bulkWrite(copied.map(event => ({ updateOne: {
                        filter: { _id: event.eventId, event },
                        update: { $setOnInsert: { event, attempts: 0, nextAttemptAt: now,
                            ...(event.reviewReason ? { state: 'needs_review', review: { reason: event.reviewReason, at: now } } : { state: 'pending' }) } },
                        upsert: true,
                    } })), { ordered: false });
                }
                const marker = 'billingAccount.meteredUsagePendingAt';
                const unset: Record<string, ''> = Object.fromEntries(copied.map(event => [`billingAccount.meteredUsageEvents.${event.eventId}`, ''] as const));
                if (!remaining.length) unset[marker] = '';
                const saved = await accounts.updateOne({ _id: row._id, authSubject: row.authSubject, 'billingAccount.revision': row.billingAccount.revision }, {
                    $inc: { 'billingAccount.revision': 1 },
                    $unset: unset,
                    ...(remaining.length ? { $set: { [marker]: new Date(remaining[0].timestamp) } } : {}),
                });
                if (saved.matchedCount) result.published += copied.length;
                else result.more = true;
            } catch { result.failed++; }
        }
    }
    return result;
}

function timestampReview(event: NativeUsageEvent, now: Date): ReviewReason | undefined {
    const age = +now - Date.parse(event.timestamp);
    if (!Number.isFinite(age) || age < -MAX_FUTURE_SKEW_MS) return 'invalid_timestamp';
    if (age >= MAX_EVENT_AGE_MS) return 'ingestion_window_elapsed';
}

async function lookup(usage: UsageApi, event: NativeUsageEvent): Promise<'delivered' | 'absent' | 'conflicting_provider_event' | 'retry'> {
    try {
        const found = await usage.retrieve(event.eventId);
        if (!found) return 'absent';
        return sameEvent(event, found) ? 'delivered' : 'conflicting_provider_event';
    } catch { return 'retry'; }
}

async function lookupBatch(usage: UsageApi, rows: DeliveryRow[], deadline: number) {
    const proofs = new Map<string, Awaited<ReturnType<typeof lookup>>>();
    for (let offset = 0; offset < rows.length && Date.now() < deadline; offset += LOOKUP_CONCURRENCY) {
        await Promise.all(rows.slice(offset, offset + LOOKUP_CONCURRENCY).map(async row => {
            proofs.set(row._id, await lookup(usage, row.event));
        }));
    }
    return proofs;
}

async function ingest(usage: UsageApi, rows: DeliveryRow[], clock: () => Date, deadline: number, outcomes: Map<string, DeliveryOutcome>): Promise<void> {
    const events = rows.filter(row => {
        const issue = timestampReview(row.event, clock());
        if (issue) outcomes.set(row._id, issue);
        return !issue;
    });
    if (!events.length) return;
    if (Date.now() >= deadline) {
        for (const row of events) outcomes.set(row._id, 'defer');
        return;
    }
    let rejected = false;
    try {
        const count = await usage.ingest(events.map(({ event }) => ({ eventId: event.eventId, eventName: event.eventName,
            customer: event.customer, timestamp: event.timestamp, quantity: event.quantity })));
        if (count === events.length) {
            for (const row of events) outcomes.set(row._id, 'delivered');
            return;
        }
    } catch (error) {
        rejected = error instanceof PaymentProviderError && ['invalid_request', 'preflight_failed', 'unsupported'].includes(error.code);
    }
    // A count cannot establish which events arrived. Keep the same IDs and timestamps
    // after a lost response, ambiguous count, or expired worker lease.
    const proofs = await lookupBatch(usage, events, deadline);
    const unconfirmed: DeliveryRow[] = [];
    for (const row of events) {
        const result = proofs.get(row._id) ?? 'retry';
        if (result === 'absent' && rejected) unconfirmed.push(row);
        else outcomes.set(row._id, result === 'absent' ? 'retry' : result);
    }
    if (!unconfirmed.length) return;
    if (events.length === 1) {
        outcomes.set(unconfirmed[0]._id, 'provider_rejected');
        return;
    }
    // Isolate a definitively rejected row so it cannot block other customers.
    const split = Math.ceil(unconfirmed.length / 2);
    await ingest(usage, unconfirmed.slice(0, split), clock, deadline, outcomes);
    await ingest(usage, unconfirmed.slice(split), clock, deadline, outcomes);
}

/** Report only to the exact saved merchant and environment. Delivery is idempotent at Dodo. */
export async function processMeteredUsageEvents(db: Db, adapter: UsageAdapter, options: { now?: () => Date; limit?: number } = {}) {
    const result = { delivered: 0, retried: 0, review: 0, more: false };
    const clock = options.now ?? (() => new Date());
    const max = Math.max(1, Math.min(Math.trunc(options.limit ?? 50) || 1, 100));
    const usage = adapter.usage;
    if (!usage || adapter.scope.provider !== 'dodo') return result;
    const collection = db.collection<DeliveryRow>(METERED_USAGE_EVENTS);
    const now = clock(), leaseToken = randomUUID(), deadline = Date.now() + DELIVERY_BUDGET_MS;
    const due: Filter<DeliveryRow> = {
        'event.customer.provider': adapter.scope.provider, 'event.customer.merchantAccount': adapter.scope.merchantAccount,
        'event.customer.environment': adapter.scope.environment, state: { $in: ['pending', 'delivering'] }, nextAttemptAt: { $lte: now },
    };
    const candidates = await collection.find(due, { projection: { _id: 1 } }).sort({ nextAttemptAt: 1, _id: 1 }).limit(max + 1).toArray();
    result.more = candidates.length > max;
    if (!candidates.length) return result;
    const ids = candidates.slice(0, max).map(row => row._id);
    await collection.updateMany({ ...due, _id: { $in: ids } }, {
        $set: { state: 'delivering', leaseToken, nextAttemptAt: new Date(+now + DELIVERY_LEASE_MS) }, $inc: { attempts: 1 },
    });
    const rows = await collection.find({ _id: { $in: ids }, leaseToken }).toArray();
    const outcomes = new Map<string, DeliveryOutcome>();
    const ready: DeliveryRow[] = [];
    const needsLookup = rows.filter(row => row.attempts > 1 || timestampReview(row.event, now));
    const proofs = await lookupBatch(usage, needsLookup, deadline);
    for (const row of rows) {
        const issue = timestampReview(row.event, clock());
        const proof = proofs.get(row._id) ?? (row.attempts > 1 ? 'defer' : 'absent');
        if (proof === 'delivered' || proof === 'conflicting_provider_event') outcomes.set(row._id, proof);
        else if (issue) outcomes.set(row._id, issue);
        else if (proof === 'retry' || proof === 'defer') outcomes.set(row._id, proof);
        else ready.push(row);
    }
    await ingest(usage, ready, clock, deadline, outcomes);
    const updates: Record<'delivered' | 'retried' | 'review', AnyBulkWriteOperation<DeliveryRow>[]> = { delivered: [], retried: [], review: [] };
    for (const row of rows) {
        const outcome = outcomes.get(row._id), at = clock();
        const fence = { _id: row._id, state: 'delivering' as const, leaseToken };
        const delay = outcome === 'defer' ? RETRY_DELAYS_MS[0] : RETRY_DELAYS_MS[row.attempts - 1];
        if (outcome === 'delivered') {
            updates.delivered.push({ updateOne: { filter: fence,
                update: { $set: { state: 'delivered', deliveredAt: at }, $unset: { leaseToken: '' } } } });
        } else if ((outcome === 'retry' || outcome === 'defer') && delay !== undefined && !timestampReview(row.event, at)) {
            const nextAttemptAt = new Date(Math.min(+at + delay, Date.parse(row.event.timestamp) + MAX_EVENT_AGE_MS));
            updates.retried.push({ updateOne: { filter: fence,
                update: { $set: { state: 'pending', nextAttemptAt }, $unset: { leaseToken: '' },
                    ...(outcome === 'defer' ? { $inc: { attempts: -1 } } : {}) } } });
        } else {
            const reason = !outcome || outcome === 'retry' || outcome === 'defer' ? timestampReview(row.event, at) ?? 'unconfirmed_delivery' : outcome;
            updates.review.push({ updateOne: { filter: fence,
                update: { $set: { state: 'needs_review', review: { reason, at } }, $unset: { leaseToken: '' } } } });
        }
    }
    for (const state of ['delivered', 'retried', 'review'] as const) {
        if (updates[state].length) result[state] = (await collection.bulkWrite(updates[state], { ordered: false })).matchedCount;
    }
    return result;
}

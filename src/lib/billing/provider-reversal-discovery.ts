import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { enqueueProviderReversalCandidate } from './provider-events';
import type { PaymentProviderAdapter, ReversalKind } from './providers/contract';

interface Cursor {
    _id: string;
    through: Date;
    page: number;
    windowEnd?: Date;
    lease?: { token: string; until: Date };
}

interface Dependencies {
    db: Db;
    adapter: PaymentProviderAdapter;
    now?: () => Date;
}

const COLLECTION = 'billing_provider_reversal_cursors';
const PAGE_SIZE = 5;
const HISTORY_LAG_MS = 60_000;
const HISTORY_OVERLAP_MS = 15 * 60_000;
const LEASE_MS = 60_000;

async function discoverKind(deps: Dependencies, history: NonNullable<PaymentProviderAdapter['reversalHistory']>, kind: ReversalKind) {
    const { adapter, db } = deps;
    const scope = adapter.scope;
    const now = deps.now?.() ?? new Date();
    const _id = createHash('sha256').update(JSON.stringify([
        scope.provider, scope.merchantAccount, scope.environment, history.partition, kind,
    ])).digest('hex');
    const cursors = db.collection<Cursor>(COLLECTION);
    // The first pass covers the retained history for this exact provider partition.
    await cursors.updateOne({ _id }, { $setOnInsert: { through: new Date(0), page: 0 } }, { upsert: true });
    const lease = { token: randomUUID(), until: new Date(now.getTime() + LEASE_MS) };
    const row = await cursors.findOneAndUpdate({ _id,
        $or: [{ lease: { $exists: false } }, { 'lease.until': { $lte: now } }],
    }, { $set: { lease } }, { returnDocument: 'after' });
    const result = { pages: 0, queued: 0, failed: 0 };
    if (!row) return result;

    const fence = { _id, 'lease.token': lease.token };
    try {
        const from = new Date(Math.max(0, row.through.getTime() - HISTORY_OVERLAP_MS));
        const to = row.windowEnd ?? new Date(now.getTime() - HISTORY_LAG_MS);
        if (to <= row.through) return result;
        const response = await history.list({ kind, from, to, page: row.page, limit: PAGE_SIZE });
        if (response.candidates.length > PAGE_SIZE || response.candidates.some(candidate => {
            const timestamp = Date.parse(candidate.createdAt);
            return candidate.reference.kind !== kind || !Number.isFinite(timestamp) || timestamp < from.getTime() || timestamp > to.getTime();
        }) || (response.nextPage !== undefined && response.nextPage !== row.page + 1)) {
            throw new Error('Inconsistent reversal discovery page.');
        }
        // Advance only after every candidate is durably in the inbox. A crash
        // before this write safely replays the same page and identities.
        for (const candidate of response.candidates) {
            if (await enqueueProviderReversalCandidate(candidate, deps)) result.queued++;
        }
        const update = response.nextPage !== undefined
            ? { $set: { windowEnd: to, page: response.nextPage } }
            : { $set: { through: to, page: 0 }, $unset: { windowEnd: '' as const } };
        const advanced = await cursors.updateOne(fence, update);
        if (!advanced.matchedCount) throw new Error('Reversal discovery cursor changed during the provider read.');
        result.pages++;
    } catch {
        result.failed++;
    } finally {
        await cursors.updateOne(fence, { $unset: { lease: '' } });
    }
    return result;
}

/** Bounded work per invocation. Candidate lookup and retries run through the normal inbox. */
export async function discoverProviderReversals(deps: Dependencies) {
    const history = deps.adapter.reversalHistory;
    const result = { pages: 0, queued: 0, failed: 0 };
    if (!history) return result;
    const outcomes = await Promise.allSettled((['refund', 'dispute'] as const).map(kind => discoverKind(deps, history, kind)));
    for (const outcome of outcomes) {
        if (outcome.status === 'rejected') result.failed++;
        else {
            result.pages += outcome.value.pages;
            result.queued += outcome.value.queued;
            result.failed += outcome.value.failed;
        }
    }
    return result;
}

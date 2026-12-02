import assert from 'node:assert/strict';
import test from 'node:test';
import type { Db } from 'mongodb';
import { externalReference, PaymentProviderError, type NativeUsageEvent } from '@/lib/billing/providers/contract';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { METERED_USAGE_EVENTS, processMeteredUsageEvents, publishMeteredUsageEvents, recordMeteredUsage, type MeteredUsageEventIntent } from './metered-usage-events';

type Filter = Record<string, unknown>;
type Update = { updateOne: { filter: Filter; update: Filter; upsert?: boolean } };
const scope = { provider: 'dodo', merchantAccount: 'merchant', environment: 'test' } as const;
const started = new Date('2026-11-25T00:00:00.000Z');
const minutesAfter = (minutes: number) => new Date(+started + minutes * 60_000);
const target = { subject: 'owner', contractId: 'contract', customer: externalReference(scope, 'customer', 'customer') };
const input = { kind: 'transcription', sourceId: 'recording-receipt', occurredAt: started, quantity: 8 } as const;

class MeteredFixture extends MemoryBillingDatabase {
    beforeAccountWrite?: () => void;

    override asDb() {
        return { collection: (name: string) => {
            const rows = this.collection(name);
            return {
                find: (filter: Filter) => rows.find(filter['billingAccount.meteredUsagePendingAt']
                    ? { ...filter, 'billingAccount.meteredUsagePendingAt': { $exists: true } } : filter),
                updateOne: async (filter: Filter, update: Filter) => {
                    this.beforeAccountWrite?.();
                    return rows.updateOne(filter, update);
                },
                updateMany: async (filter: Filter, update: Filter) => {
                    for (const row of await rows.find(filter).toArray()) await rows.updateOne({ ...filter, _id: row._id }, update);
                },
                bulkWrite: async (updates: Update[]) => {
                    let matchedCount = 0;
                    for (const { updateOne } of updates) {
                        if (updateOne.upsert && !await rows.findOne(updateOne.filter)) {
                            await rows.insertOne({ _id: updateOne.filter._id, ...(updateOne.update.$setOnInsert as Filter) });
                        } else matchedCount += (await rows.updateOne(updateOne.filter, updateOne.update)).matchedCount;
                    }
                    return { matchedCount };
                },
            };
        } } as unknown as Db;
    }

    async account(owner: typeof target | (typeof target & { subject: string }) = target, collection = 'users') {
        const journal = { meteredUsageEvents: {} as Record<string, MeteredUsageEventIntent>, meteredUsagePendingAt: undefined as Date | undefined };
        recordMeteredUsage(journal, owner, input);
        const user = userFixture({ authSubject: owner.subject });
        const account = { ...journal, revision: 0 };
        await this.collection(collection).insertOne({ ...user, billingAccount: account });
        return { id: user._id, event: Object.values(journal.meteredUsageEvents)[0] };
    }

    async publish(at = started) { return publishMeteredUsageEvents(this.asDb(), { now: at }); }
    rows() { return this.collection(METERED_USAGE_EVENTS).values; }
}

test('the atomic journal is deterministic, exact, and scoped by owner and contract', () => {
    const journal = { meteredUsageEvents: {} as Record<string, MeteredUsageEventIntent> };
    const changed = { ...input, quantity: 9 };
    recordMeteredUsage(journal, target, input);
    recordMeteredUsage(journal, target, input);
    assert.throws(() => recordMeteredUsage(journal, target, changed), /changed/);
    assert.throws(() => recordMeteredUsage(journal, target, { ...input, occurredAt: minutesAfter(1) }), /changed/);
    recordMeteredUsage(journal, { ...target, contractId: 'later-contract' }, input);
    recordMeteredUsage(journal, { ...target, subject: 'second-owner' }, input);
    recordMeteredUsage(journal, { ...target, customer: { ...target.customer, environment: 'live' } }, input);
    recordMeteredUsage(journal, target, { ...input, kind: 'storage', quantity: 0 });
    assert.equal(Object.keys(journal.meteredUsageEvents).length, 4);
});

test('publishing reuses an existing detached row after losing the account revision fence, including erased accounts', async () => {
    const fixture = new MeteredFixture();
    const first = await fixture.account();
    await fixture.account({ ...target, subject: 'erased' }, 'billing_deleted_accounts');
    fixture.beforeAccountWrite = () => {
        fixture.beforeAccountWrite = undefined;
        fixture.user().billingAccount!.revision++;
    };
    assert.deepEqual(await fixture.publish(), { published: 1, failed: 0, more: true });
    assert.equal(fixture.rows().length, 2);
    assert.equal(fixture.user().billingAccount!.meteredUsageEvents?.[first.event.eventId].quantity, 8);
    assert.deepEqual(await fixture.publish(), { published: 1, failed: 0, more: false });
    assert.deepEqual(await fixture.publish(), { published: 0, failed: 0, more: false });
    assert.equal(fixture.rows().length, 2);
    assert.equal(fixture.user().billingAccount!.meteredUsagePendingAt, undefined);
});

test('concurrent workers send one batch and select only their exact merchant and mode', async () => {
    const fixture = new MeteredFixture();
    const { event } = await fixture.account();
    await fixture.account({ ...target, subject: 'live-owner', customer: { ...target.customer, environment: 'live' } } as typeof target);
    await fixture.publish();
    const calls: NativeUsageEvent[][] = [];
    const adapter = { scope, usage: { ingest: async (events: readonly NativeUsageEvent[]) => { calls.push([...events]); return events.length; }, retrieve: async () => null } };
    const outcomes = await Promise.all([1, 2].map(() => processMeteredUsageEvents(fixture.asDb(), adapter, { now: () => started })));
    const { subject: _subject, contractId: _contractId, sourceId: _sourceId, ...providerEvent } = event;
    assert.deepEqual(calls, [[providerEvent]]);
    assert.equal(outcomes.reduce((total, outcome) => total + outcome.delivered, 0), 1);
    assert.equal(fixture.rows().filter(row => row.state === 'pending').length, 1);
});

test('a lost response is confirmed by exact event lookup, and a different provider quantity goes to review', async () => {
    const fixture = new MeteredFixture();
    const a = await fixture.account();
    const b = await fixture.account({ ...target, subject: 'second' });
    await fixture.publish();
    const adapter = { scope, usage: {
        ingest: async () => { throw new PaymentProviderError('uncertain', 'response unavailable'); },
        retrieve: async (id: string) => id === a.event.eventId ? a.event : { ...b.event, quantity: b.event.quantity + 1 },
    } };
    assert.deepEqual(await processMeteredUsageEvents(fixture.asDb(), adapter, { now: () => started }),
        { delivered: 1, retried: 0, review: 1, more: false });
    assert.deepEqual(fixture.rows().find(row => row._id === b.event.eventId)?.review, { reason: 'conflicting_provider_event', at: started });
});

test('a zero count retries without changing the event and an aged event never gets a new billing timestamp', async () => {
    const fixture = new MeteredFixture();
    await fixture.account();
    await fixture.publish();
    const sends: NativeUsageEvent[][] = [];
    const adapter = { scope, usage: { ingest: async (events: readonly NativeUsageEvent[]) => { sends.push([...events]); return 0; }, retrieve: async () => null } };
    assert.equal((await processMeteredUsageEvents(fixture.asDb(), adapter, { now: () => started })).retried, 1);
    assert.equal((await processMeteredUsageEvents(fixture.asDb(), adapter, { now: () => minutesAfter(1) })).retried, 1);
    assert.deepEqual(sends[0], sends[1]);
    assert.equal((await processMeteredUsageEvents(fixture.asDb(), adapter, { now: () => minutesAfter(61) })).review, 1);
    assert.equal(sends.length, 2);
    assert.deepEqual(fixture.rows()[0].review, { reason: 'ingestion_window_elapsed', at: minutesAfter(61) });
});

test('an ambiguous product boundary is held and definite rejection does not poison another event', async () => {
    const fixture = new MeteredFixture();
    const bad = await fixture.account();
    await fixture.account({ ...target, subject: 'healthy' });
    recordMeteredUsage(fixture.user().billingAccount!, target, { ...input, sourceId: 'other-contract', reviewReason: 'metered_contract_changed' });
    await fixture.publish();
    const sends: string[][] = [];
    const adapter = { scope, usage: { ingest: async (events: readonly NativeUsageEvent[]) => {
        sends.push(events.map(event => event.eventId));
        if (events.some(event => event.eventId === bad.event.eventId)) throw new PaymentProviderError('invalid_request', 'Event refused');
        return events.length;
    }, retrieve: async () => null } };
    assert.deepEqual(await processMeteredUsageEvents(fixture.asDb(), adapter, { now: () => started }),
        { delivered: 1, retried: 0, review: 1, more: false });
    const checkpoint = fixture.rows().find(row => (row.event as MeteredUsageEventIntent).sourceId === 'other-contract')!;
    assert.deepEqual(checkpoint.review, { reason: 'metered_contract_changed', at: started });
    assert.ok(sends.flat().every(id => id !== checkpoint._id));
});

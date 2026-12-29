import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { clone, contractFixture, fixtureUsageTariffs, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import { ensureLocalPeriod, syncLocalStorage } from '@/lib/billing/local-usage';
import { externalReference } from '@/lib/billing/providers/contract';
import { processStorageRecovery } from './storage-recovery';
import { storageRecoveryPreview, saveStorageRecoverySelection } from './storage-recovery-preview';
import { processUncoveredRemovals } from './storage-recovery-removal';
import { protectedRecordingIds } from '@/lib/billing/storage-recovery-selection';
import type { PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import type { LocalBillingWorkerConnection } from './worker-connection';

const scope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
const day = 86400_000, gib = 1024 ** 3;
const start = new Date('2026-01-01T00:00:00Z');
const at = (offset: number) => new Date(+start + day * offset);
const pack = { key: 'extra', version: 'one', name: 'Extra storage', storageBytes: gib, amountMinor: 600 };
const consent = (limit = 20) => ({ usage: { storage: true, transcription: false, monthlyLimitMinor: limit } });

function fixture() {
    const memory = new MemoryBillingDatabase();
    const local = contractFixture({ allowance: { storageBytes: gib, transcriptionSeconds: 100 } });
    local.paidThrough!.end = at(31);
    const account = postpaidLedgerFixture(local, start);
    const user = userFixture({ localBilling: local, planKey: local.terms.planKey, billingAccount: account,
        storageUsed: 2 * gib, billingEntitlement: { source: 'subscription', reference: local.contractId, grantedAt: start } });
    memory.collection('users').values.push({ ...user });
    for (const name of ['early', 'late']) memory.collection('recordings').values.push({ _id: new ObjectId(), authSubject: user.authSubject,
        createdAt: start, fileName: name, fileSize: gib, transcriptionStatus: 'completed', r2Key: name });
    const run = (offset = 0) => processStorageRecovery(memory.asDb(), scope, at(offset));
    return { memory, user: memory.user(), run, local, account, notices: memory.collection('notifications').values };
}

test('disabling paid storage starts one scoped 30-day clock, sends reminders once and never removes data or changes charges', async () => {
    const { run, user, local, account, notices } = fixture();
    const before = clone({ local, account, entitlement: user.billingEntitlement });
    const attempts = await Promise.all([run(), run()]);
    assert.equal(attempts.reduce((total, result) => total + result.started, 0), 1);
    assert.equal(attempts.reduce((total, result) => total + result.failed, 0), 0);
    assert.deepEqual(user.storageRecovery, { contractId: local.contractId, startedAt: start, purgeAt: at(30), warnings: [0] });
    user.billingSettings = consent();
    await run(12);
    assert.deepEqual(user.storageRecovery?.startedAt, start);
    user.billingSettings = { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } };
    await run(23);
    await run(23);
    await run(29);
    await run(30);
    assert.deepEqual(user.storageRecovery?.warnings, [0, 23, 29]);
    assert.deepEqual(user.storageRecovery?.purgeAt, at(30));
    assert.deepEqual(user.storageRecovery?.finalWarningAt, at(29));
    assert.ok(user.storageRecovery?.protectedHash);
    assert.equal(notices.length, 3);
    assert.ok(notices.every(row => row.link === '/settings?tab=billing' && String(row.userId) === String(user._id)));
    assert.deepEqual({ local, account, entitlement: user.billingEntitlement }, before);
    assert.equal(user.billingRecovery, undefined);
    assert.equal(user.storageUsed, 2 * gib);
});

test('actual current capacity includes a paid pack, excludes a scheduled pack and resolves after returning within coverage', async () => {
    const { user, local, run, notices } = fixture();
    local.paidThrough!.storageAddon = pack;
    local.scheduledStorageAddon = { id: 'remove', effectiveAt: at(31), tier: null };
    assert.equal((await run()).started, 0);
    delete local.paidThrough!.storageAddon;
    local.scheduledStorageAddon = { id: 'add', effectiveAt: at(31), tier: pack };
    assert.equal((await run(1)).started, 1);
    user.storageUsed = gib;
    assert.equal((await run(2)).restored, 1);
    assert.equal(user.storageRecovery, undefined);
    await run(29);
    assert.equal(notices.length, 1);
});

test('an insufficient monthly limit triggers recovery and a valid assessed peak clears it even when storage is then disabled', async () => {
    const { user, local, account, run } = fixture();
    const period = ensureLocalPeriod(account, local, start);
    user.billingSettings = consent(20);
    assert.equal((await run()).started, 0);
    user.billingSettings = consent(19);
    assert.equal((await run(1)).started, 1);
    user.billingSettings = consent(20);
    await run(2);
    assert.deepEqual(user.storageRecovery?.startedAt, at(1));
    syncLocalStorage(account, period, user.storageUsed, true, false, at(2), 20);
    user.billingSettings = { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } };
    assert.equal((await run(3)).restored, 1);
    assert.equal((await run(4)).started, 0);
    assert.equal(Object.hasOwn(user, 'storageRecovery'), false);
    local.paidThrough!.start = at(31);
    local.paidThrough!.end = at(59);
    account.postpaidUsage!.cycle = { start: at(31), end: at(59) };
    assert.equal((await run(31)).started, 1);
    assert.deepEqual(user.storageRecovery?.purgeAt, at(61));
});

test('a cached peak, unearned hold or incorrect usage amount cannot disguise uncovered storage', async () => {
    const { user, local, account, run } = fixture();
    const period = ensureLocalPeriod(account, local, start);
    user.storagePeakUsed = user.storageUsed;
    user.storagePeakPeriodEnd = period.end;
    period.storagePeakBytes = user.storageUsed;
    period.storageHeldMicros = 200000;
    assert.equal((await run()).started, 1);
    period.storage.quantity = 1000;
    period.storage.grossEarnedMicros = 200000;
    assert.equal((await run(1)).restored, 0);
    assert.deepEqual(user.storageRecovery?.purgeAt, at(30));
});

test('other merchants, environments and inactive or inconsistent contracts cannot start storage notices', async () => {
    const { user, memory, local, account, run, notices } = fixture();
    await processStorageRecovery(memory.asDb(), { ...scope, merchantAccount: 'other' }, start);
    await processStorageRecovery(memory.asDb(), { ...scope, environment: 'live' }, start);
    user.billingRecovery = { startedAt: start, purgeAt: at(30), warnings: [] };
    await run(1);
    assert.deepEqual(user.billingRecovery, { startedAt: start, purgeAt: at(30), warnings: [] });
    delete user.billingRecovery;
    user.disabled = true;
    await run(1);
    delete user.disabled;
    local.state = 'ended';
    await run(1);
    local.state = 'active';
    await run(31);
    account.postpaidUsage!.contractId = 'another';
    await run(1);
    assert.equal(user.storageRecovery, undefined);
    assert.equal(notices.length, 0);
});

test('a Founder retaining trial files still needs coverage before the first mandate, and deleting all files resolves it', async () => {
    const { user, run, account, local } = fixture();
    local.source = 'lifetime';
    local.terms.interval = 'lifetime';
    user.planKey = local.terms.planKey = 'lifetime';
    local.lifetimeUsageOffer = externalReference(scope, 'offer', 'usage');
    local.allowance.storageBytes = 0;
    local.tariffs = fixtureUsageTariffs('lifetime');
    delete local.paidThrough;
    delete account.postpaidUsage;
    user.billingEntitlement!.source = 'lifetime';
    assert.equal((await run()).started, 1);
    user.storageUsed = 0;
    assert.equal((await run(1)).restored, 1);
    assert.equal(user.storageRecovery, undefined);
});

test('priority choices are protected first and automatic selection skips files that do not fit', () => {
    const files = [{ id: 'new', bytes: 7 }, { id: 'middle', bytes: 4 }, { id: 'old', bytes: 3 }];
    assert.deepEqual([...protectedRecordingIds(files, 10, [])], ['new', 'old']);
    assert.deepEqual([...protectedRecordingIds(files, 10, ['middle'])], ['middle', 'old']);
    assert.deepEqual([...protectedRecordingIds(files, 0, [])], []);
    for (const pins of [['new', 'middle'], ['missing'], ['old', 'old']]) {
        assert.throws(() => protectedRecordingIds(files, 10, pins));
    }
});

async function warnedAccount(finalDay = 29) {
    const f = fixture();
    const db = f.memory.asDb();
    const usage = f.account.postpaidUsage!;
    const files = f.memory.collection('recordings').values;
    await f.run();
    await f.run(23);
    await f.run(finalDay);
    const authorization = { authorization: usage.authorization, customer: usage.customer, offer: usage.offer,
        status: 'ready', hasPaymentMethod: true, operationId: usage.purchaseOperationId };
    const payment = { kind: 'on_demand', status: 'succeeded', payment: f.local.initialPayment, authorization: usage.authorization,
        customer: usage.customer, total: f.local.terms.price, reversals: 'none' };
    const adapter = { scope, postpaid: { retrieveAuthorization: async () => authorization },
        retrievePayment: async () => payment } as unknown as PaymentProviderAdapter;
    const connection: LocalBillingWorkerConnection = { adapter, collectionStatus: 'ready' };
    const remove = (day = 30) => processUncoveredRemovals(db, connection, () => at(day));
    return { ...f, db, files, remove, usage, adapter, authorization, connection, payment };
}

test('the saved keep list, byte capacity and account are checked before committing only uncovered recordings', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: +at(29) });
    const { memory, user, db, files, remove, run } = await warnedAccount();
    memory.collection('recordings').values.push({ ...files[1], _id: new ObjectId(), authSubject: 'another-account' });
    const first = await storageRecoveryPreview(db, user);
    assert.ok(first);
    assert.deepEqual(first.files.map(file => [file.name, file.keep]), [['late', true], ['early', false]]);
    const save = (pinned: string[]) => saveStorageRecoverySelection(db, user.authSubject, { pinned, version: first.version });
    assert.equal(await save(first.files.map(file => file.id)), undefined);
    assert.equal(await save([new ObjectId().toHexString()]), undefined);
    const selected = await save([first.files[1].id]);
    assert.deepEqual(selected?.files.map(file => file.keep), [false, true]);
    assert.equal(await save([]), undefined);
    assert.equal((await remove(29)).claimed, 0);
    assert.deepEqual(await remove(), { claimed: 1, failed: 0 });
    assert.ok(user.storageRecovery?.removingAt);
    assert.equal((await remove()).claimed, 0);
    assert.equal(files[0].apiDeletion, undefined);
    assert.equal((files[1].apiDeletion as { channel: string }).channel, 'storage-recovery');
    assert.equal(files[2].apiDeletion, undefined);
    assert.equal(await storageRecoveryPreview(db, user), undefined);
    // Upload maintenance finishes the irreversible intent. The following sweep releases the fence.
    files.splice(1, 1);
    user.storageUsed = gib;
    await run(30);
    await run(30);
    assert.equal(user.storageRecovery, undefined);
    assert.equal(user.localBilling?.state, 'active');
});

test('a late final warning preserves at least one day and a changed keep set requires fresh notice', async () => {
    const { user, remove, files, run } = await warnedAccount(30);
    assert.deepEqual(user.storageRecovery?.purgeAt, at(31));
    assert.equal((await remove()).claimed, 0);
    const fresh = await warnedAccount();
    fresh.files[1]._id = new ObjectId();
    assert.equal((await fresh.remove()).claimed, 0);
    await fresh.run(30);
    assert.deepEqual(fresh.user.storageRecovery?.purgeAt, at(31));
    assert.ok(files.every(row => !row.apiDeletion));
    await run(30);
    assert.deepEqual(user.storageRecovery?.purgeAt, at(31));
});

test('uncertain coverage, ongoing work and last-second restoration cannot enqueue deletion', async () => {
    const scenarios: Array<(f: Awaited<ReturnType<typeof warnedAccount>>) => void> = [
        f => { f.connection.collectionStatus = 'paused'; },
        f => { f.authorization.operationId = 'other'; },
        f => { f.payment.reversals = 'pending'; },
        f => { f.usage.issue = 'payment_failed'; },
        f => { f.user.billingSettings = consent(); },
        f => { f.local.paidThrough!.storageAddon = pack; },
        f => { f.usage.usagePlan = 'standard'; },
        f => { f.user.uploadReservations = { pending: 10 }; },
        f => { f.user.storageRecovery!.warnings = [0, 29]; },
        f => { f.user.storageUsed += 1; },
        f => { f.memory.collection('export_jobs').values.push({ authSubject: f.user.authSubject, status: 'processing' }); },
        f => {
            const read = f.adapter.retrievePayment;
            f.adapter.retrievePayment = async ref => {
                f.user.billingSettings = consent();
                return read(ref);
            };
        },
    ];
    for (const mutate of scenarios) {
        const f = await warnedAccount();
        mutate(f);
        assert.deepEqual(await f.remove(), { claimed: 0, failed: 0 }, String(mutate));
        assert.ok(f.files.every(row => !row.apiDeletion));
    }
    const unavailable = await warnedAccount();
    unavailable.adapter.retrievePayment = async () => { throw new Error('offline'); };
    assert.deepEqual(await unavailable.remove(), { claimed: 0, failed: 1 });
    assert.ok(unavailable.files.every(row => !row.apiDeletion));
});

test('a verified Founder with no paid storage keeps ownership after all uncovered files are claimed', async () => {
    const { user, memory, run, account, local } = fixture();
    local.source = 'lifetime';
    local.terms.interval = 'lifetime';
    user.planKey = local.terms.planKey = 'lifetime';
    local.lifetimeUsageOffer = externalReference(scope, 'offer', 'usage');
    local.allowance.storageBytes = 0;
    local.tariffs = fixtureUsageTariffs('lifetime');
    delete local.paidThrough;
    delete account.postpaidUsage;
    user.billingEntitlement!.source = 'lifetime';
    const adapter = { scope, retrievePayment: async () => ({
        kind: 'one_time', status: 'succeeded', payment: local.initialPayment, customer: local.customer, total: local.terms.price,
        reversals: 'none', products: [{ offer: local.offer, quantity: 1 }],
    }) } as unknown as PaymentProviderAdapter;
    const connection = { adapter, collectionStatus: 'ready' } as const;
    const db = memory.asDb();
    await run();
    await run(23);
    await run(29);
    const preview = await storageRecoveryPreview(db, user);
    assert.equal(preview?.capacityBytes, 0);
    assert.ok(preview?.files.every(file => !file.keep));
    assert.deepEqual(await processUncoveredRemovals(db, connection, () => at(30)), { claimed: 2, failed: 0 });
    assert.equal(user.localBilling?.source, 'lifetime');
    assert.equal(user.billingEntitlement?.source, 'lifetime');
    assert.equal(user.localBilling?.state, 'active');
});

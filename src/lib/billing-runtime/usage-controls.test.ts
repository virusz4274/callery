import assert from 'node:assert/strict';
import test from 'node:test';
import { contractFixture, fixtureUsageTariffs, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import { checkStorageConsent, retainedStoragePreview } from '@/lib/billing/storage-preview';
import { parseUsagePreferences, usageEnabled, type UsagePreferences } from '@/lib/billing/usage-preferences';
import { monthlyUsageMicros } from '@/lib/billing/local-usage';
import { nextPostpaidCollection, nextUsageInvoiceAt } from '@/lib/billing/postpaid-collection';
import { reserveLocalUploadUsage, completeLocalUploadUsage, releaseLocalUploadUsage, openLocalBillingPeriod } from './local-usage-ledger';
import { createTranscriptionReceipt, settleCanonicalTranscription } from './transcription-receipt';

const GiB = 1024 ** 3;

function fixture(usage: UsagePreferences) {
    const contract = contractFixture({ allowance: { storageBytes: 0, transcriptionSeconds: 0 },
        tariffs: fixtureUsageTariffs('recurring', 'standard', { transcription: '1.25', storage: '0.01' }) });
    contract.terms.planKey = 'standard';
    const account = postpaidLedgerFixture(contract);
    const memory = new MemoryBillingDatabase();
    const owner = userFixture({ localBilling: contract, storageUsed: 0, billingAccount: account,
        billingSettings: { usage } });
    memory.collection('users').values.push({ ...owner });
    const db = memory.asDb();
    const upload = (id: string, bytes: number) => reserveLocalUploadUsage('owner', id, bytes, new Date(), db);
    const audio = (id: string) => createTranscriptionReceipt(memory.user(), 'recording', id, 'soniox', undefined, 60, 500, db);
    return { memory, audio, upload, db };
}

test('explicit spending choices require both consents and a bounded integer amount in cents', () => {
    const valid = { storage: true, transcription: false, monthlyLimitMinor: 300 };
    assert.deepEqual(parseUsagePreferences(valid), valid);
    for (const amount of [undefined, '20', -1, 0, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
        assert.equal(parseUsagePreferences({ ...valid, monthlyLimitMinor: amount }), undefined);
    }
    assert.equal(parseUsagePreferences({ allowOverage: true }), undefined);
    assert.equal(parseUsagePreferences({ ...valid, allowOverage: true }), undefined);
    assert.equal(parseUsagePreferences({ ...valid, storage: 'false' }), undefined);
    assert.ok(parseUsagePreferences({ storage: false, transcription: false, monthlyLimitMinor: 0 }));
});

test('a different tier cannot lend its spending limit to a contract', async () => {
    const { memory, upload } = fixture({ storage: true, transcription: false, monthlyLimitMinor: 3000 });
    const account = memory.user().billingAccount!;
    account.postpaidUsage!.usagePlan = 'pro';
    await assert.rejects(upload('wrong-tier', GiB), /being confirmed/);
    assert.equal(account.postpaidUsage!.reservedMicros, 0);
});

test('each resource requires its own consent on all four combinations', async t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    for (const storage of [false, true]) for (const transcription of [false, true]) {
        const { memory, upload, audio } = fixture({ storage, transcription, monthlyLimitMinor: 50 });
        assert.equal(usageEnabled(memory.user(), 'storage'), storage);
        assert.equal(usageEnabled(memory.user(), 'transcription'), transcription);
        if (storage) await upload('file', GiB);
        else await assert.rejects(upload('file', GiB), /storage allowance|Included storage/i);
        if (transcription) await audio('call');
        else await assert.rejects(audio('call'), /transcription allowance/i);
    }
});

test('concurrent uploads share the peak and customer budget with audio, even after settlement', async t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    const { audio, upload, memory, db } = fixture({ storage: true, transcription: true, monthlyLimitMinor: 15 });
    const results = await Promise.allSettled([upload('a', GiB), upload('b', GiB)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.match(results.find(result => result.status === 'rejected')!.reason.message, /monthly spending limit/);
    const id = Object.keys(memory.user().uploadReservations!)[0];
    await releaseLocalUploadUsage('owner', id, db);
    await upload('c', GiB);
    const receipt = await audio('one');
    await assert.rejects(audio('two'), /monthly spending limit/);
    await completeLocalUploadUsage('owner', 'c', GiB, 60, new Date(), db);
    await settleCanonicalTranscription('owner', { ...receipt, readyAt: new Date() }, db);
    const account = memory.user().billingAccount!;
    const period = Object.values(account.localUsage!.periods)[0];
    assert.equal(monthlyUsageMicros(account.localUsage!, period), 150000);
    account.postpaidUsage!.outstandingMicros = 0;
    await assert.rejects(audio('after-payment'), /monthly spending limit/);
    await assert.rejects(upload('extra-byte', 1), /monthly spending limit/);
});

test('overflow stops at 20 GiB including the last byte in staging, even with a large budget', async () => {
    const { memory, upload } = fixture({ storage: true, transcription: false, monthlyLimitMinor: 5000 });
    memory.user().storageUsed = 20 * GiB - 1;
    await upload('last', 1);
    await assert.rejects(upload('too-big', 1), /20 GiB/);
    assert.deepEqual(memory.user().uploadReservations, { last: 1 });
});

test('the renewal preview counts a pending upload once and rejects a new budget too small for it', async () => {
    const usage = { storage: true, transcription: false, monthlyLimitMinor: 10 };
    const { memory, upload } = fixture(usage);
    await upload('pending', GiB);
    const owner = memory.user();
    const preview = retainedStoragePreview(owner)!;
    assert.equal(preview.currentMicros, 0);
    assert.equal(preview.monthlyMicros, 100_000);
    assert.throws(() => checkStorageConsent(owner, { ...usage, monthlyLimitMinor: 9 }, preview.id, new Date()), /monthly spending limit/);
    assert.doesNotThrow(() => checkStorageConsent(owner, { ...usage, storage: false, monthlyLimitMinor: 0 }, undefined, new Date()));
});

test('a staged trial upload must complete before new paid uploads can use the same allowance', async () => {
    const { memory, upload } = fixture({ storage: true, transcription: false, monthlyLimitMinor: 1 });
    const user = memory.user();
    user.localBilling!.allowance.storageBytes = 10 * GiB;
    user.storageUsed = 9 * GiB + 100 * 1024 ** 2;
    user.uploadReservations = { trial: 100 * 1024 ** 2 };
    await assert.rejects(upload('paid', GiB), /trial uploads/);
    assert.deepEqual(memory.user().uploadReservations, { trial: 100 * 1024 ** 2 });
});

test('a scheduled smaller prepaid pack counts the final staged byte and permits release', async () => {
    const { memory, upload, db } = fixture({ storage: true, transcription: false, monthlyLimitMinor: 100 });
    const contract = memory.user().localBilling!;
    const active = { key: 'large', name: 'Large', version: 'v1', amountMinor: 600, storageBytes: 100 * GiB };
    contract.paidThrough!.storageAddon = active;
    contract.scheduledStorageAddon = { id: 'smaller', effectiveAt: contract.paidThrough!.end, tier: { ...active, key: 'small', storageBytes: GiB } };
    await upload('final', GiB);
    await assert.rejects(upload('overflow', 1), /scheduled storage capacity/);
    await releaseLocalUploadUsage('owner', 'final', db);
    await upload('smaller', 1);
});

test('retained storage cannot bypass the budget when another month opens', () => {
    const { memory } = fixture({ storage: true, transcription: false, monthlyLimitMinor: 9 });
    memory.user().storageUsed = GiB;
    assert.throws(() => openLocalBillingPeriod(memory.user().billingAccount!, memory.user(), new Date()), /monthly spending limit/);
    assert.equal(memory.user().billingAccount!.postpaidUsage!.outstandingMicros, 0);
});

test('Founder leaves room for subminimum carry and waits for outstanding reservations before opening a large archive', async () => {
    const { memory, upload } = fixture({ storage: true, transcription: false, monthlyLimitMinor: 5000 });
    const user = memory.user();
    user.localBilling!.source = 'lifetime';
    Object.assign(user.localBilling!.terms, { planKey: 'lifetime', interval: 'lifetime' });
    user.localBilling!.tariffs = fixtureUsageTariffs('lifetime', 'founder', { storage: '0.005' });
    const state = user.billingAccount!.postpaidUsage!;
    Object.assign(state, { baseMinor: 0, usagePlan: 'lifetime' });
    user.storageUsed = 680 * GiB - 1;
    const atLimit = structuredClone(user);
    assert.equal(openLocalBillingPeriod(atLimit.billingAccount!, atLimit, new Date()).storage.grossEarnedMicros, 34_000_000);
    // This monthly peak is already assessed, and an early payment cleared the balance.
    const ledger = user.billingAccount!;
    openLocalBillingPeriod(ledger, user, new Date());
    state.outstandingMicros = 0;
    await upload('fits', 1);
    await assert.rejects(upload('over', 1), /Founder storage limit/);
    const closing = { ...state, outstandingMicros: 999_999, reservedMicros: 1_000_000 };
    assert.equal(nextPostpaidCollection(closing, closing.cycle.end, false, undefined, 34_000_000), undefined);
    closing.reservedMicros = 0;
    assert.equal(nextPostpaidCollection(closing, closing.cycle.end, false, undefined, 34_000_000)?.kind, 'advance');
});

test('Founder subminimum amounts carry to the next quarter without rounding or an extra invoice', () => {
    const { memory } = fixture({ storage: true, transcription: false, monthlyLimitMinor: 1000 });
    const state = memory.user().billingAccount!.postpaidUsage!;
    const start = new Date('2026-01-31T00:00:00Z'), end = new Date('2026-04-30T00:00:00Z');
    Object.assign(state, { baseMinor: 0, usagePlan: 'lifetime', anchorAt: start,
        cycle: { start: new Date('2026-03-31T00:00:00Z'), end }, outstandingMicros: 750000 });
    assert.equal(+nextUsageInvoiceAt(state), +end);
    assert.equal(nextPostpaidCollection(state, end, false)?.kind, 'advance');
    state.outstandingMicros = 1500000;
    assert.equal(nextPostpaidCollection(state, end, false)?.kind, 'renewal');
});

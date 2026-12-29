import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { INTERNAL_STORAGE_EXPENSES, recordInternalStorageExpense } from './internal-storage-expenses';

test('Internal storage observations preserve legacy allocations and track the physical monthly peak', async () => {
    const memory = new MemoryBillingDatabase(), user = userFixture({ planKey: 'internal', storageAllocation: 1024 ** 4,
        storageUsed: 1024 ** 3, billingEntitlement: { source: 'admin', grantedAt: new Date() } });
    await recordInternalStorageExpense(user, memory.asDb(), new Date('2026-10-22'));
    user.storageUsed = 512 * 1024 ** 2;
    await recordInternalStorageExpense(user, memory.asDb(), new Date('2026-10-23'));
    const row = memory.collection(INTERNAL_STORAGE_EXPENSES).values[0];
    assert.equal(row.observedPeakBytes, 1024 ** 3);
    assert.equal(row.retainedBytes, 512 * 1024 ** 2);
    assert.equal(row.actualCostMicros, undefined);
    assert.equal(row.observationCount, 2);
    assert.equal(user.storageAllocation, 1024 ** 4);
    assert.equal(user.billingAccount, undefined);
    assert.equal(memory.collection('billing_operator_budget').values.length, 0);
});

test('monthly Internal storage observations keep provenance and existing actual cost evidence', async () => {
    const memory = new MemoryBillingDatabase(), user = userFixture({ planKey: 'internal', storageUsed: 2 * 1024 ** 3,
        billingEntitlement: { source: 'admin', grantedAt: new Date() } });
    await recordInternalStorageExpense(user, memory.asDb(), new Date('2026-10-31'));
    const storage = memory.collection(INTERNAL_STORAGE_EXPENSES);
    await storage.updateOne({ _id: storage.values[0]._id }, { $set: { actualCostMicros: 12_345, actualEvidenceId: 'fixture-invoice' } });
    await recordInternalStorageExpense(user, memory.asDb(), new Date('2026-10-31T12:00:00Z'));
    await recordInternalStorageExpense(user, memory.asDb(), new Date('2026-10-30'));
    await recordInternalStorageExpense(user, memory.asDb(), new Date('2026-11-01'));
    assert.equal(storage.values.length, 2);
    const [october, november] = storage.values;
    assert.equal(october.month, '2026-10');
    assert.deepEqual(october.firstObservedAt, new Date('2026-10-31'));
    assert.deepEqual(october.observedAt, new Date('2026-10-31T12:00:00Z'));
    assert.equal(october.observationCount, 2);
    assert.equal(october.revision, 2);
    assert.equal(october.actualCostMicros, 12_345);
    assert.equal(october.actualEvidenceId, 'fixture-invoice');
    assert.equal(november.month, '2026-11');
    assert.equal(november.observationCount, 1);
    assert.equal(november.actualCostMicros, undefined);
    assert.equal(november.actualEvidenceId, undefined);
});

test('storage expense observations cannot turn another funding source into Internal', async () => {
    const memory = new MemoryBillingDatabase();
    for (const source of ['trial', 'subscription', 'lifetime'] as const) {
        await recordInternalStorageExpense(userFixture({ planKey: 'internal', billingEntitlement: { source, grantedAt: new Date() } }), memory.asDb());
    }
    await recordInternalStorageExpense(userFixture({ planKey: 'custom', billingEntitlement: { source: 'admin', grantedAt: new Date() } }), memory.asDb());
    assert.equal(memory.collection(INTERNAL_STORAGE_EXPENSES).values.length, 0);
});

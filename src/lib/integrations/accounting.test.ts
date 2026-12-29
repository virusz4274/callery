import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { reserveUpload } from './accounting';

test('only an Internal grant omits the archive quota in managed upload reservations', async t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    const memory = new MemoryBillingDatabase();
    const users = memory.collection('users');
    users.values.push({ ...userFixture({ planKey: 'internal', role: 'user', storageAllocation: 0, storageUsed: 2 * 1024 ** 4,
        billingEntitlement: { source: 'admin', grantedAt: new Date() } }) });
    // Inspect the actual Mongo predicate. The in-memory fixture does not implement $objectToArray.
    const update = t.mock.method(users, 'updateOne', async () => ({ matchedCount: 1, modifiedCount: 1 }));
    const predicate = (index: number) => {
        const filter = update.mock.calls[index].arguments[0];
        assert.ok(filter);
        return filter;
    };
    const reserve = () => reserveUpload('owner', 'upload', 1, memory.asDb());
    await reserve();
    const filter = predicate(0);
    assert.equal(filter.planKey, 'internal');
    assert.deepEqual(filter.billingEntitlement, memory.user().billingEntitlement);
    const conditions = (filter.$expr as { $and: unknown[] }).$and;
    assert.equal(conditions.length, 2);
    assert.match(JSON.stringify(conditions[0]), /,10\]/);
    assert.ok(JSON.stringify(conditions[1]).includes(String(5 * 1024 ** 3)));
    assert.doesNotMatch(JSON.stringify(conditions), /storageAllocation/);
    memory.user().planKey = 'custom';
    memory.user().role = 'admin';
    await assert.rejects(reserve(), /contact your administrator/);
    memory.user().storageUsed = 0;
    memory.user().storageAllocation = 1;
    await reserve();
    assert.match(JSON.stringify(predicate(1).$expr), /storageAllocation/);
    memory.user().planKey = 'internal';
    delete memory.user().billingEntitlement;
    await assert.rejects(reserve(), /verification/);
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    memory.user().storageUsed = 2 * 1024 ** 4;
    await reserve();
    assert.doesNotMatch(JSON.stringify(predicate(2).$expr), /storageAllocation/);
});

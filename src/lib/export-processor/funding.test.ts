import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import { contractFixture, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { createExportJob } from '@/lib/db/export-jobs';
import type { User } from '@/lib/db/types';

const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/export-processor/policy.ts')) {
        const source = specifier === '@/lib/config' ? `export function billingEnabled(){return true;}` : undefined;
        if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return next(specifier, context);
} });
const { assertFreshExportWindow, reserveExportBudget, finishExportBudget, exportBudgetFields, linkRecoveryExportBudget, getRecoveryExport, withExportRequestLease } = await import('./policy');
test.after(() => hook.deregister());
const snapshot = { revision: 'immutable-source', bytes: 100, estimatedArchiveBytes: 1024 ** 3, count: 1 };

function setup(source: 'trial' | 'grant' | 'internal' | 'customer' | 'recovery') {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const user = userFixture({ planKey: source === 'internal' ? 'internal' : source === 'grant' ? 'custom' : source === 'trial' ? 'free-trial' : 'standard',
        ...(source === 'customer' ? { localBilling: contractFixture() } : {}),
        ...(source === 'trial' ? { trialEndsAt: new Date(Date.now() + 30 * 86400_000) } : {}),
        billingEntitlement: { source: source === 'trial' ? 'trial' : ['grant', 'internal'].includes(source) ? 'admin' : 'subscription', grantedAt: new Date() },
        ...(source === 'recovery' ? { billingRecovery: { startedAt: new Date(), purgeAt: new Date(Date.now() + 30 * 86400_000), warnings: [] } } : {}) });
    memory.collection('users').values.push(user as unknown as Record<string, unknown>);
    return { memory, db, user };
}

test('managed exports use entitlement and physical limits without monetary admission', async () => {
    for (const mode of ['customer', 'trial', 'grant', 'internal'] as const) {
        const { db, memory } = setup(mode);
        const budget = await reserveExportBudget('owner', snapshot, db);
        assert.equal(budget?.source, mode);
        await finishExportBudget('owner', budget!, db);
        assert.equal(memory.user().billingAccount, undefined);
        assert.equal(memory.collection('export_recovery_pools').values.length, 0);
        await assert.rejects(reserveExportBudget('owner', { ...snapshot, estimatedArchiveBytes: 2 * 1024 ** 4 + 1 }, db), /supported export size/);
    }
});

test('changing content does not mint another fresh export inside 24 hours', async () => {
    const { db, memory } = setup('customer'), now = new Date();
    memory.collection('export_jobs').values.push({ _id: new ObjectId(), authSubject: 'owner', status: 'completed',
        sourceRevision: 'old-content', createdAt: new Date(now.getTime() - 1000), exportAccessSource: 'customer' });
    await assert.rejects(assertFreshExportWindow('owner', db, now), /per 24 hours/);
    await assertFreshExportWindow('another-owner', db, now);
    await assertFreshExportWindow('owner', db, new Date(now.getTime() + 24 * 60 * 60_000));
});

test('recovery reservation resumes after a crash immediately after claim insertion', async () => {
    const { db, memory } = setup('recovery'), claims = memory.collection('export_recovery_claims');
    const update = claims.updateOne.bind(claims);
    let crash = true;
    Object.assign(claims, { updateOne: async (filter: Record<string, unknown>, patch: Record<string, unknown>, options?: { upsert?: boolean }) => {
        const result = await update(filter, patch, options);
        if (crash) { crash = false; throw new Error('Simulated process loss after claim'); }
        return result;
    } });
    await assert.rejects(reserveExportBudget('owner', snapshot, db), /process loss/);
    const budget = await reserveExportBudget('owner', snapshot, db);
    assert.equal(budget?.source, 'recovery');
    assert.equal(claims.values.length, 1);
    assert.equal(memory.collection('export_recovery_pools').values.length, 0);
});

test('recovery claim and deterministic job creation are idempotent after interruption', async () => {
    const { db, memory } = setup('recovery'), pools = memory.collection('export_recovery_pools');
    const budget = await reserveExportBudget('owner', snapshot, db);
    const data = { authSubject: 'owner', status: 'pending' as const, progress: 0, totalRecordings: 1, processedRecordings: 0,
        parts: [], checkpoint: { nextPartNumber: 1 }, sourceRevision: snapshot.revision, ...exportBudgetFields(budget) };
    const first = await createExportJob(data, db, new ObjectId(budget!.jobId));
    const retry = await createExportJob(data, db, new ObjectId(budget!.jobId));
    await linkRecoveryExportBudget('owner', budget, retry._id.toString(), db);
    assert.ok(first._id.equals(retry._id));
    assert.equal(memory.collection('export_jobs').values.length, 1);
    assert.equal(pools.values.length, 0);
    assert.equal(await getRecoveryExport('owner', db), first._id.toString());
    assert.equal((memory.user() as User).billingRecovery?.exportJobId, first._id.toString());
});

test('an unused recovery budget released before job insertion may resume the same admission', async () => {
    const { db, memory } = setup('recovery');
    const first = await reserveExportBudget('owner', snapshot, db);
    await finishExportBudget('owner', first!, db);
    assert.equal(memory.collection('export_recovery_pools').values.length, 0);
    const retry = await reserveExportBudget('owner', snapshot, db);
    assert.equal(retry!.id, first!.id);
    assert.equal(retry!.jobId, first!.jobId);
    assert.equal(memory.collection('export_recovery_pools').values.length, 0);
});

test('export request leases exclude concurrent preparation and fence a lost owner', async () => {
    const { db, memory } = setup('customer');
    await withExportRequestLease('owner', async (_database, assertOwned) => {
        await assertOwned();
        await assert.rejects(withExportRequestLease('owner', async () => {}, db), /Another export request/);
        const lease = memory.collection('export_request_leases').values[0];
        lease.owner = 'new-owner';
        await assert.rejects(assertOwned(), /lease expired/);
    }, db);
    assert.equal(memory.collection('export_request_leases').values[0].owner, 'new-owner');
});

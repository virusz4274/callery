import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { MemoryBillingDatabase } from '@/test/billing-fixtures';

const state = new MemoryBillingDatabase();
(globalThis as Record<symbol, unknown>)[Symbol.for('callery.test.recording-stats')] = state;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/recordings/stats.ts')) {
        const source = specifier === '@/lib/mongodb'
            ? "export const Collections={RECORDINGS:'recordings'};export async function getMongoDb(){return globalThis[Symbol.for('callery.test.recording-stats')].asDb();}"
            : specifier === '../users' ? 'export async function findUserByAuthSubject(){return null;}' : undefined;
        if (source) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { getDashboardStats } = await import('./stats');
hook.deregister();

test('monthly recording statistics include March 1 after February and exclude future and archived calls', async t => {
    const now = new Date('2026-03-31T12:00:00Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    const first = new Date('2026-03-01T00:00:00Z');
    const rows = state.collection('recordings').values;
    for (const recordedAt of [new Date(+first - 1), first, now, new Date(+now + 1)]) rows.push({ authSubject: 'owner', recordedAt });
    rows.push({ authSubject: 'owner', recordedAt: first, isArchived: true }, { authSubject: 'other', recordedAt: first });
    assert.equal((await getDashboardStats('owner')).newThisMonth, 2);
});

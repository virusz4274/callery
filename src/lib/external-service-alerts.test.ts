import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';

const key = Symbol.for('callery.test.service-incidents');
const fixture = { db: new MemoryBillingDatabase(), email: [] as string[], notices: [] as string[] };
(globalThis as Record<symbol, unknown>)[key] = fixture;
const state = "globalThis[Symbol.for('callery.test.service-incidents')]";
const modules: Record<string, string> = {
    '@sentry/nextjs': 'export function withScope() {}',
    '@/lib/mongodb': `export const Collections={USERS:'users',EXTERNAL_SERVICE_INCIDENTS:'incidents'};export async function getMongoDb(){return ${state}.db.asDb();}`,
    '@/lib/email': `export async function sendNotificationEmail(message){${state}.email.push(message.to);return true;}`,
    '@/lib/notifications': `export async function createNotification(id, type, title){${state}.notices.push(title);}`,
};
const hook = registerHooks({ resolve(specifier, context, next) {
    const source = context.parentURL?.endsWith('/external-service-incidents.ts') && modules[specifier];
    return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(specifier, context);
} });
const { reportExternalServiceIncident, resolveExternalServiceIncidentById } = await import('./external-service-incidents');
hook.deregister();

function setup() {
    fixture.db = new MemoryBillingDatabase();
    fixture.notices.length = fixture.email.length = 0;
    const admin = userFixture({ role: 'admin', email: 'active@example.test' });
    fixture.db.collection('users').values.push({ ...admin },
        { ...admin, disabled: true, email: 'disabled@example.test' },
        { ...admin, softDelete: { isDeleted: true }, email: 'deleted@example.test' },
        { ...admin, teamInvitationPending: true, email: 'pending@example.test' });
    return () => reportExternalServiceIncident({ provider: 'Fixture', operation: 'jobs', error: new Error('Timeout'), notifyAdmins: true });
}

test('concurrent failures open one incident and notify only active administrators', async () => {
    const report = setup();
    const [first, second] = await Promise.all([report(), report()]);
    assert.equal(first.id, second.id);
    assert.equal(fixture.db.collection('incidents').values.length, 1);
    assert.equal(fixture.db.collection('incidents').values[0].occurrenceCount, 2);
    assert.deepEqual(fixture.email, ['active@example.test']);
    assert.deepEqual(fixture.notices, ['Fixture degraded']);
    assert.equal(await resolveExternalServiceIncidentById(first.id), true);
    const reopened = await report();
    assert.notEqual(first.id, reopened.id);
    assert.equal(fixture.db.collection('incidents').values.length, 2);
});

test('Gemini summaries retain distinct redacted failure types, escalate repeats and resolve on recovery', async () => {
    setup();
    const { geminiSummaryIncidents } = await import('@/services/ai/gemini-service');
    const incidents = fixture.db.collection('incidents');
    Object.assign(incidents, {
        async updateMany(filter: Record<string, unknown>, update: Record<string, unknown>) {
            for (const row of await incidents.find(filter).toArray()) await incidents.updateOne({ _id: row._id }, update);
        },
    });
    for (let i = 0; i < 3; i++) {
        await geminiSummaryIncidents.report({ status: 503, message: 'Synthetic response' });
        await geminiSummaryIncidents.report(new Error('Rate limit, synthetic response'));
    }
    await geminiSummaryIncidents.report(new Error('Unauthorized, synthetic response'));
    assert.deepEqual(incidents.values.map(row => [row.errorKind, row.occurrenceCount, row.retryable, row.severity, row.status]), [
        ['upstream_5xx', 3, true, 'down', 'open'],
        ['rate_limit', 3, true, 'down', 'open'],
        ['auth', 1, false, 'down', 'open'],
    ]);
    assert.doesNotMatch(JSON.stringify(incidents.values), /synthetic response/i);
    await geminiSummaryIncidents.resolve();
    assert.ok(incidents.values.every(row => row.status === 'resolved'));
});

test('one escalation bypasses cooldown and suppressed occurrences do not postpone the next reminder', async t => {
    const report = setup();
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-07T08:00:00Z') });
    const first = await report();
    t.mock.timers.tick(600_000);
    assert.equal((await report()).cooldownUntil, first.cooldownUntil);
    t.mock.timers.tick(600_000);
    await Promise.all([report(), report()]);
    assert.deepEqual(fixture.notices, ['Fixture degraded', 'Fixture down']);
    for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(600_000);
        await report();
    }
    assert.deepEqual(fixture.notices, ['Fixture degraded', 'Fixture down', 'Fixture down']);
});

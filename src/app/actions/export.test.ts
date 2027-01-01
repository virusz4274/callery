import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import type { ExportJob } from '@/lib/db/types';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';

type State = { memory: MemoryBillingDatabase; actor: string | null; team: boolean; verified: number; checkpointUnavailable: boolean; after: (() => Promise<void>)[]; processed: string[] };
const key = Symbol.for('vosift.test.export-retry-actions');
const shared = globalThis as typeof globalThis & { [key]: State };
const s = `globalThis[Symbol.for('vosift.test.export-retry-actions')]`;
const databaseModule = `export const Collections={USERS:'users',RECORDINGS:'recordings',EXPORT_JOBS:'export_jobs',SYSTEM_SETTINGS:'system_settings'};export async function getMongoDb(){return ${s}.memory.asDb();}`;
const hook = registerHooks({ resolve(specifier, context, next) {
    const parent = context.parentURL || '';
    let source: string | undefined;
    if (specifier === '@/lib/mongodb' || parent.endsWith('/lib/team-policy.ts') && specifier === './mongodb') source = databaseModule;
    if (parent.endsWith('/actions/export.ts') || parent.endsWith('/export-processor/requests.ts')) {
        if (specifier === '@/lib/auth-utils') source = `export async function getAuthSubjectFromSession(){return ${s}.actor;}`;
        if (specifier === 'next/server') source = `export function after(work){${s}.after.push(work);}`;
        if (specifier === '@/lib/export-processor') source = `export async function processExport(jobId){${s}.processed.push(jobId);}`;
        if (specifier === '@/lib/export-processor/object-lifecycle') source = `export async function confirmExportJobAdmission(){}`;
    }
    if (parent.endsWith('/export-processor/downloads.ts') && specifier === '@/lib/r2') {
        source = `export async function getSignedR2Url(key){return 'renewed-' + key;}`;
    }
    if (parent.endsWith('/lib/team-policy.ts')) {
        if (specifier === './db/users/lookup') source = `export async function findUserByAuthSubject(subject){return ${s}.memory.asDb().collection('users').findOne({authSubject:subject});}`;
        if (specifier === './db/recordings') source = `export async function getRecordingById(){return null;}`;
        if (specifier === './db/recordings/hydrate-contacts') source = `export async function hydrateRecordingContacts(_subject,rows){return rows;}`;
    }
    if (parent.endsWith('/lib/team-settings.ts') && specifier === './db/users/lookup') {
        source = `export async function getSystemSettings(){return {team:{enabled:${s}.team}};}`;
    }
    if (parent.endsWith('/export-processor/failed-retry.ts') && specifier === './object-lifecycle') {
        source = `export async function verifyCheckpointParts(){${s}.verified++;if(${s}.checkpointUnavailable)throw new Error('Synthetic unavailable object');}`;
    }
    if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    return next(specifier, context);
} });
const { retryExport, getExportStatus, startExport } = await import('./export');
const { getExportSourceSnapshot, assertFreshExportWindow } = await import('@/lib/export-processor/policy');
hook.deregister();

async function setup(overrides: Partial<ExportJob> = {}) {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const state: State = { memory, actor: 'owner', team: false, verified: 0, checkpointUnavailable: false, after: [], processed: [] };
    shared[key] = state;
    memory.collection('users').values.push(userFixture({ role: 'user' }) as unknown as Record<string, unknown>);
    const recordings = memory.collection('recordings');
    recordings.values.push({ _id: new ObjectId(), authSubject: 'owner', updatedAt: new Date('2026-10-01'), fileSize: 100, documentBytes: 50 });
    Object.assign(recordings, { aggregate: () => ({ async *[Symbol.asyncIterator]() { for (const row of recordings.values) yield row; } }) });
    const source = await getExportSourceSnapshot('owner', db);
    const job: ExportJob = {
        _id: new ObjectId(), authSubject: 'owner', requestedByAuthSubject: 'original-requester', status: 'failed',
        progress: 0, totalRecordings: source.count, processedRecordings: 0, parts: [], checkpoint: { nextPartNumber: 1 },
        sourceRevision: source.revision, sourceBytes: source.bytes, estimatedArchiveBytes: source.estimatedArchiveBytes,
        createdAt: new Date(Date.now() - 60_000), updatedAt: new Date(Date.now() - 30_000),
        archiveExpiresAt: new Date(Date.now() + 86400_000), generationAttempts: 1, error: 'fetch failed', failure: { stage: 'source-download', code: 'transport', retryable: true, occurredAt: new Date() }, ...overrides,
    };
    memory.collection('export_jobs').values.push(job as unknown as Record<string, unknown>);
    return { memory, db, state, job, row: memory.collection('export_jobs').values[0] };
}

test('manual retry requeues the same job without changing checkpoint, archive expiry or fresh quota', async () => {
    const { db, memory, job, row, state } = await setup();
    const snapshot = structuredClone({ createdAt: row.createdAt, archiveExpiresAt: row.archiveExpiresAt, checkpoint: row.checkpoint,
        sourceRevision: row.sourceRevision, sourceBytes: row.sourceBytes, estimatedArchiveBytes: row.estimatedArchiveBytes });
    assert.equal((await getExportStatus())?.retryAvailable, true);
    assert.deepEqual(await retryExport(job._id.toString()), { success: true, jobId: job._id.toString() });
    assert.equal(row.status, 'pending'); assert.equal(row.generationAttempts, 1); assert.equal(row.requestedByAuthSubject, 'owner');
    assert.equal(row.error, undefined); assert.equal(row.failure, undefined);
    for (const [name, value] of Object.entries(snapshot)) assert.deepEqual(row[name], value);
    assert.equal(state.verified, 1); assert.equal(memory.collection('export_jobs').values.length, 1);
    await assert.rejects(assertFreshExportWindow('owner', db), /per 24 hours/);
    assert.deepEqual(await retryExport(job._id.toString()), { success: true, jobId: job._id.toString(), cached: true });
    assert.equal(state.verified, 1);
});

test('Start export still applies the fresh window rather than automatically retrying a failure', async () => {
    const { job, row } = await setup();
    const result = await startExport();
    assert.equal(result.success, false);
    assert.match('message' in result ? result.message : '', /per 24 hours/);
    assert.equal(row.status, 'failed'); assert.equal(row.generationAttempts, 1);
    assert.equal((await getExportStatus())?.id, job._id.toString());
});

test('a linked archive renews only its owner’s selected part URLs, even when a newer export exists', async () => {
    const expiresAt = new Date(Date.now() + 86_400_000);
    const { memory, job, state } = await setup({ status: 'completed', progress: 100,
        parts: [{ key: 'linked-archive', size: 123, url: 'expired-link', expiresAt: new Date(0) }] });
    const latestId = new ObjectId();
    memory.collection('export_jobs').values.unshift({ ...job, _id: latestId, createdAt: new Date(),
        parts: [{ key: 'latest-archive', url: 'expired-link', expiresAt: new Date(0) }] });
    assert.equal((await getExportStatus())?.id, latestId.toHexString());
    const selected = await getExportStatus(undefined, job._id.toHexString());
    assert.equal(selected?.id, job._id.toHexString());
    assert.equal(selected.parts[0].url, 'renewed-linked-archive');
    assert.ok(Date.parse(selected.parts[0].expiresAt) > Date.now());
    state.actor = null;
    assert.equal(await getExportStatus(undefined, job._id.toHexString()), null);
    state.actor = 'unrelated';
    memory.collection('users').values.push(userFixture({ _id: new ObjectId(), authSubject: state.actor }) as unknown as Record<string, unknown>);
    assert.equal(await getExportStatus(undefined, job._id.toHexString()), null);
    state.actor = 'owner';
    memory.user().billingRecovery = { startedAt: new Date(), purgeAt: expiresAt, warnings: [], exportJobId: latestId.toHexString() };
    assert.equal(await getExportStatus(undefined, job._id.toHexString()), null);
});

test('concurrent manual retry requests enqueue at most one generation', async () => {
    const { job, row, state } = await setup();
    const results = await Promise.all([retryExport(job._id.toString()), retryExport(job._id.toString())]);
    assert.equal(results.filter(result => result.success).length, 1);
    assert.equal(state.verified, 1); assert.equal(row.status, 'pending'); assert.equal(row.generationAttempts, 1);
});

test('retry requires current requester authorization and preserves former employee admin access', async () => {
    const { memory, state, job, row } = await setup();
    state.actor = null;
    await assert.rejects(retryExport(job._id.toString()), /Unauthorized/);
    state.actor = 'another-member';
    memory.collection('users').values.push(userFixture({ _id: new ObjectId(), authSubject: state.actor, role: 'user' }) as unknown as Record<string, unknown>);
    assert.equal((await retryExport(job._id.toString())).success, false);
    await assert.rejects(retryExport(job._id.toString(), memory.user()._id.toString()), /Unauthorized/);
    state.team = true; state.actor = 'active-admin';
    memory.collection('users').values.push(userFixture({ _id: new ObjectId(), authSubject: state.actor, role: 'admin' }) as unknown as Record<string, unknown>);
    memory.user().disabled = true;
    const result = await retryExport(job._id.toString(), memory.user()._id.toString());
    assert.equal(result.success, true); assert.equal(row.requestedByAuthSubject, 'active-admin'); assert.equal(row.authSubject, 'owner');
});

test('unsafe or exhausted failed jobs expose a reason and remain failed', async () => {
    const scenarios: [Partial<ExportJob>, RegExp][] = [
        [{ generationAttempts: 2 }, /single retry/], [{ cleanupPending: true }, /being removed/],
        [{ abortedAt: new Date() }, /being removed/], [{ cleanedAt: new Date() }, /being removed/],
        [{ archiveExpiresAt: new Date(0) }, /expired/], [{ sourceRevision: undefined }, /cannot be safely resumed/],
        [{ failure: undefined, error: 'unknown provider message' }, /cannot be retried/],
        [{ failure: { stage: 'archive-upload', code: 'permission', retryable: false, occurredAt: new Date() } }, /cannot be retried/],
        [{ checkpoint: { nextPartNumber: 2 } }, /cannot be safely resumed/],
    ];
    for (const [overrides, reason] of scenarios) {
        const { job, row } = await setup(overrides);
        const status = await getExportStatus();
        assert.equal(status?.retryAvailable, false); assert.match(status?.retryUnavailableReason || '', reason);
        const result = await retryExport(job._id.toString());
        assert.equal(result.success, false); assert.match('message' in result ? result.message : '', reason);
        assert.equal(row.status, 'failed');
    }
});

test('source changes, missing checkpoint objects, old jobs and a lost cleanup CAS refuse recovery', async () => {
    {
        const { memory, job } = await setup();
        memory.collection('recordings').values[0].updatedAt = new Date();
        const result = await retryExport(job._id.toString());
        assert.match('message' in result ? result.message || '' : '', /Recordings changed/);
    }
    {
        const { state, job, row } = await setup(); state.checkpointUnavailable = true;
        const result = await retryExport(job._id.toString());
        assert.match('message' in result ? result.message || '' : '', /saved archive parts could not be verified/); assert.equal(row.status, 'failed');
    }
    {
        const { memory, job } = await setup();
        memory.collection('export_jobs').values.unshift({ _id: new ObjectId(), authSubject: 'owner', status: 'completed' });
        const result = await retryExport(job._id.toString());
        assert.match('message' in result ? result.message || '' : '', /latest failed export/);
    }
    {
        const { memory, job, row } = await setup();
        const jobs = memory.collection('export_jobs'), update = jobs.updateOne.bind(jobs);
        Object.assign(jobs, { updateOne: async (filter: Record<string, unknown>, patch: Record<string, unknown>) => {
            if ((patch.$set as Record<string, unknown>)?.status === 'pending') row.cleanupPending = true;
            return update(filter, patch);
        } });
        const result = await retryExport(job._id.toString());
        assert.match('message' in result ? result.message || '' : '', /changed while its retry/); assert.equal(row.status, 'failed');
    }
});

test('manual retry preserves the single billing recovery identity and refuses ended or unrelated windows', async () => {
    const { memory, job, row } = await setup({ exportAccessSource: 'recovery', recoveryClaimId: 'accepted-recovery' });
    memory.user().billingRecovery = { startedAt: new Date(Date.now() - 86400_000), purgeAt: new Date(Date.now() + 86400_000), warnings: [], exportJobId: job._id.toString() };
    assert.equal((await retryExport(job._id.toString())).success, true);
    assert.equal(row.recoveryClaimId, 'accepted-recovery'); assert.equal(row.exportAccessSource, 'recovery');
    assert.equal(memory.user().billingRecovery?.exportJobId, job._id.toString());
    for (const mode of ['expired', 'different', 'purging'] as const) {
        const next = await setup();
        next.memory.user().billingRecovery = { startedAt: new Date(), purgeAt: new Date(mode === 'expired' ? 0 : Date.now() + 86400_000), warnings: [],
            exportJobId: mode === 'different' ? new ObjectId().toString() : next.job._id.toString(), ...(mode === 'purging' ? { purgingAt: new Date() } : {}) };
        assert.equal((await retryExport(next.job._id.toString())).success, false); assert.equal(next.row.status, 'failed');
    }
});

test('export status selects the current failed recovery identity ahead of unrelated later archives', async () => {
    const { memory, job } = await setup({ exportAccessSource: 'recovery', recoveryClaimId: 'accepted-recovery' });
    memory.user().billingRecovery = { startedAt: new Date(Date.now() - 86400_000), purgeAt: new Date(Date.now() + 86400_000), warnings: [], exportJobId: job._id.toString() };
    memory.collection('export_jobs').values.unshift({ _id: new ObjectId(), authSubject: 'owner', status: 'pending' });
    const status = await getExportStatus();
    assert.equal(status?.id, job._id.toString()); assert.equal(status?.retryAvailable, true);
});

test('idempotent retry responses still reject expired, revoked and unrelated queued archives', async () => {
    for (const mode of ['expired', 'revoked', 'old', 'other-recovery', 'ended-recovery'] as const) {
        const { job, memory, row } = await setup({ status: 'pending' });
        if (mode === 'expired') row.archiveExpiresAt = new Date(0);
        if (mode === 'revoked') row.cleanupPending = true;
        if (mode === 'old') memory.collection('export_jobs').values.unshift({ _id: new ObjectId(), authSubject: 'owner', status: 'pending' });
        if (mode === 'other-recovery' || mode === 'ended-recovery') memory.user().billingRecovery = {
            startedAt: new Date(), purgeAt: new Date(mode === 'ended-recovery' ? 0 : Date.now() + 86400_000), warnings: [],
            exportJobId: mode === 'other-recovery' ? new ObjectId().toString() : job._id.toString(),
        };
        assert.equal((await retryExport(job._id.toString())).success, false);
        assert.equal(row.status, 'pending'); assert.equal(row.generationAttempts, 1);
    }
});

test('development schedules a queued retry exactly once without running work inside admission', async t => {
    const { state, job } = await setup();
    const previous = process.env.NODE_ENV; Object.assign(process.env, { NODE_ENV: 'development' });
    t.after(() => { Object.assign(process.env, { NODE_ENV: previous }); });
    assert.equal((await retryExport(job._id.toString())).success, true);
    assert.equal((await retryExport(job._id.toString())).success, true);
    assert.equal(state.after.length, 1); assert.deepEqual(state.processed, []);
    await state.after[0](); assert.deepEqual(state.processed, [job._id.toString()]);
});

test('empty libraries consume no quota and an active company admin can export a retained library', async () => {
    const { memory, state } = await setup();
    memory.collection('export_jobs').values.length = 0;
    const recordings = memory.collection('recordings').values;
    const first = recordings.pop()!;
    assert.equal((await startExport()).success, false);
    assert.equal(memory.collection('export_jobs').values.length, 0);
    recordings.push(first);
    state.team = true;
    state.actor = 'active-admin';
    memory.collection('system_settings').values.push({ team: { enabled: true } });
    memory.collection('users').values.push(userFixture({ _id: new ObjectId(), authSubject: state.actor, role: 'admin' }) as unknown as Record<string, unknown>);
    memory.user().disabled = true;
    assert.equal((await startExport(String(memory.user()._id))).success, true);
    assert.equal(memory.collection('export_jobs').values.length, 1);
});

test('a newer failed export does not hide a valid previous export', async () => {
    const { memory, job } = await setup();
    const previous = { ...job, _id: new ObjectId(), status: 'completed', createdAt: new Date(Date.now() - 25 * 3600000),
        parts: [{ url: 'synthetic', expiresAt: new Date(Date.now() + 600000), size: 100, key: 'part1' }] };
    memory.collection('export_jobs').values.push(previous);
    const status = await getExportStatus();
    assert.equal(status?.status, 'failed');
    assert.equal(status?.previousArchive?.id, String(previous._id));
    previous.archiveExpiresAt = new Date(0);
    assert.equal((await getExportStatus())?.previousArchive, undefined);
});

test('an incomplete export retains access to the previous complete archive until revoked or expired', async () => {
    const { memory, job } = await setup({ status: 'completed', failure: undefined, error: undefined,
        parts: [{ key: 'partial', size: 80, missingAudio: 1, expiresAt: new Date(0), url: '' }] });
    const previous = { ...job, _id: new ObjectId(), createdAt: new Date(Date.now() - 25 * 3600000),
        parts: [{ key: 'full', size: 100, expiresAt: new Date(0), url: '' }] };
    memory.collection('export_jobs').values.push(previous);
    const status = await getExportStatus();
    assert.equal(status?.parts[0].url, 'renewed-partial');
    assert.equal(status?.previousArchive?.parts[0].url, 'renewed-full');
    previous.cleanupPending = true;
    assert.equal((await getExportStatus())?.previousArchive, undefined);
    previous.cleanupPending = false;
    previous.archiveExpiresAt = new Date(0);
    assert.equal((await getExportStatus())?.previousArchive, undefined);
});

test('a failed recovery rebuild still signs only the original partial archive until its original deadline', async () => {
    const { memory, job } = await setup({ status: 'completed', exportAccessSource: 'recovery', failure: undefined, error: undefined,
        parts: [{ key: 'published', size: 80, missingAudio: 1, expiresAt: new Date(0), url: '' }] });
    memory.user().billingRecovery = { startedAt: new Date(), purgeAt: new Date(Date.now() + 86400_000), warnings: [], exportJobId: String(job._id) };
    const deadline = +job.archiveExpiresAt;
    assert.equal((await retryExport(String(job._id))).success, true);
    assert.equal((await getExportStatus())?.parts[0].url, 'renewed-published');
    job.parts = [{ key: 'checkpoint', size: 40, expiresAt: new Date(0), url: '' }];
    job.status = 'failed';
    job.generationAttempts = 2;
    const status = await getExportStatus();
    assert.equal(status?.status, 'failed');
    assert.equal(status?.parts[0].url, 'renewed-published');
    assert.equal(status?.missingAudio, 1);
    assert.equal(+job.archiveExpiresAt, deadline);
    assert.ok(Date.parse(status!.parts[0].expiresAt) <= deadline);
    assert.equal((await startExport()).success, true);
    job.archiveExpiresAt = new Date(0);
    assert.deepEqual((await getExportStatus())?.parts, []);
});

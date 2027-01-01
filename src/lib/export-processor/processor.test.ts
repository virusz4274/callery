import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId, type Db } from 'mongodb';
import type { ExportJob, Recording } from '@/lib/db/types';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { ExportProcessingError } from './errors';
import type { ExportPartMeta } from './types';
import type { SendEmailInput } from '@/lib/email';
import type { WorkerMediaBucket } from '@/lib/worker-bindings';
import { PART_SIZE_LIMIT } from './constants';

type Upload = (subject: string, jobId: string, partNumber: number, records: Recording[], maximumBytes?: number, token?: string) => Promise<ExportPartMeta>;
type State = {
    memory: MemoryBillingDatabase; db: Db; job: ExportJob; records: Recording[]; revision: string;
    upload: Upload; uploadCalls: number; uploadTokens: (string | undefined)[];
    stored: Map<string, number>; headError?: Error; logs: unknown[][];
    emails: number; notifications: number; emailError?: Error; notificationError?: Error;
    emailDisabled?: boolean; email?: SendEmailInput; notificationLink?: string;
    settlements: boolean[];
};
const symbol = Symbol.for('vosift.test.export-processor');
const shared = globalThis as typeof globalThis & { [symbol]: State };
const stateRef = "globalThis[Symbol.for('vosift.test.export-processor')]";
const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL && /\/(?:export-processor\.ts|db\/export-jobs\.ts|export-processor\/(?:lifecycle|object-lifecycle|failed-retry)\.ts)$/.test(context.parentURL)) {
        const source = specifier === '@/lib/mongodb' ? `export const Collections={USERS:'users',EXPORT_JOBS:'export_jobs'};export async function getMongoDb(){return ${stateRef}.db;}`
            : specifier === '@/lib/db/users' ? `export async function findUserByAuthSubject(subject){return ${stateRef}.db.collection('users').findOne({authSubject:subject});}`
            : specifier === '@/lib/db/recordings' ? `export async function countRecordingsForExport(){return ${stateRef}.records.length;}export async function getRecordingsPageForExport(subject,size,cursor){const records=${stateRef}.records;const start=cursor?records.findIndex(row=>row._id.toString()===cursor.id)+1:0;return records.slice(start,start+size);}`
            : specifier === '@/lib/team-policy' ? `export async function resolveExportSubject(subject){return subject;}`
            : specifier === '@/lib/export-processor/policy' || specifier === './policy' ? `export async function getExportSourceSnapshot(){return {revision:${stateRef}.revision};}export async function getRecoveryExport(){return undefined;}export async function finishExportBudget(subject,budget,started){${stateRef}.settlements.push(started);}`
            : specifier === '@/lib/export-processor/archive' ? `export async function ensurePartUploaded(...args){const state=${stateRef};state.uploadCalls++;state.uploadTokens.push(args[5]);return state.upload(...args);}`
            : specifier === '@/lib/r2' ? `export function storageBucket(){return 'synthetic';}export function getStorageClient(){throw new Error('Unexpected live storage call');}export async function getSignedR2Url(key){return 'https://download.example.test/'+encodeURIComponent(key);}`
            : specifier === './storage-client' ? `export function getExportStorageClient(){return {async send(command){const state=${stateRef};if(command.constructor.name!=='HeadObjectCommand')throw new Error('Unexpected fixture command');if(state.headError)throw state.headError;return {ContentLength:state.stored.get(command.input.Key)};}};}`
            : specifier === '@/lib/email' ? `export async function sendNotificationEmail(input){const state=${stateRef};if(state.emailDisabled)return false;state.email=input;state.emails++;if(state.emailError)throw state.emailError;return true;}`
            : specifier === '@/lib/notifications' ? `export async function createNotification(_id,_type,_title,_message,link){const state=${stateRef};state.notifications++;state.notificationLink=link;if(state.notificationError)throw state.notificationError;}`
            : specifier === '@/lib/public-url' ? `export function getConfiguredPublicAppOrigin(){return 'https://callery.example.test:9443';}`
            : specifier === '@/lib/logger' ? `const log=(...args)=>${stateRef}.logs.push(args);export const logger={info:log,warn:log,error:log};`
            : specifier === '@/lib/config' ? `export const serverEnv={EXPORT_JOB_STALE_MINUTES:90};`
            : specifier === '@/lib/billing-runtime/account-ledger' ? `export const ledgerKey=value=>value;`
            : undefined;
        if (source) return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return next(specifier, context);
} });
const { processExport } = await import('@/lib/export-processor');
const { claimExportJob, getExportJob } = await import('@/lib/db/export-jobs');
const { requeueFailedExport } = await import('./failed-retry');
hook.deregister();

function fixture(overrides: Partial<ExportJob> = {}): State {
    const memory = new MemoryBillingDatabase();
    const job: ExportJob = {
        _id: new ObjectId(), authSubject: 'owner', requestedByAuthSubject: 'owner', status: 'pending', progress: 0, generationAttempts: 0,
        totalRecordings: 1, processedRecordings: 0, parts: [], checkpoint: { nextPartNumber: 1 },
        sourceRevision: 'immutable-source', archiveExpiresAt: new Date(Date.now() + 86_400_000),
        createdAt: new Date(), updatedAt: new Date(), ...overrides,
    };
    memory.collection('users').values.push(userFixture() as unknown as Record<string, unknown>);
    memory.collection('export_jobs').values.push(job as unknown as Record<string, unknown>);
    const date = new Date('2026-01-01');
    const recording = { _id: new ObjectId(), authSubject: 'owner', fileSize: 15, fileName: 'synthetic.wav',
        r2Key: 'synthetic-source', recordedAt: date, createdAt: date, updatedAt: date } as Recording;
    const state: State = { memory, db: memory.asDb(), job, records: [recording], revision: 'immutable-source',
        uploadCalls: 0, uploadTokens: [], stored: new Map(), logs: [], emails: 0, notifications: 0, settlements: [],
        upload: async (subject, jobId, partNumber, _records, _maximumBytes, token) => {
            assert.equal(token, job.workerToken);
            const key = `exports/${subject}/${jobId}/${token}/part_${partNumber}.zip`;
            state.stored.set(key, 123);
            memory.collection('export_object_cleanup').values.push({ _id: key, subject, jobId, owner: 'object-owner', state: 'ready',
                leaseUntil: new Date(0), expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date() });
            return { key, size: 123 };
        },
    };
    shared[symbol] = state;
    return state;
}

function transportFailure(): ExportProcessingError {
    return new ExportProcessingError('archive-upload', 'transport', new TypeError('fetch failed', {
        cause: Object.assign(new Error('private-storage-endpoint-and-secret'), { code: 'ECONNRESET' }),
    }));
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

function assertTerminalLeaseReleased(job: ExportJob) {
    assert.equal(job.workerToken, undefined);
    assert.equal(job.workerLeaseUntil, undefined);
}

function addSavedCheckpoint(state: State) {
    const key = `exports/owner/${state.job._id}/previous-worker/part_1.zip`;
    state.job.processedRecordings = 1;
    state.job.parts = [{ key, size: 123, url: '', expiresAt: new Date(0) }];
    state.job.checkpoint = { nextPartNumber: 2, cursorId: state.records[0]._id.toString(), cursorRecordedAt: state.records[0].recordedAt };
    state.stored.set(key, 123);
    const intent = { _id: key, subject: 'owner', jobId: state.job._id.toString(), owner: 'previous-object-owner', state: 'ready',
        leaseUntil: new Date(0), expiresAt: new Date(Date.now() + 60_000), createdAt: new Date() };
    state.memory.collection('export_object_cleanup').values.push(intent);
    return intent;
}

test('the real processor claims, checkpoints and completes one archive before releasing its lease', async () => {
    const state = fixture();
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.generationAttempts, 1);
    assert.equal(state.job.processedRecordings, 1);
    assert.equal(state.job.progress, 100);
    assert.equal(state.job.parts.length, 1);
    assert.equal(state.job.checkpoint.nextPartNumber, 2);
    assert.equal(state.job.cacheEligible, true);
    assert.ok(state.job.completedAt instanceof Date);
    assert.equal(state.uploadCalls, 1);
    assert.equal(state.emails, 1);
    assert.equal(state.notifications, 1);
    const exportPath = `/settings?tab=export&exportId=${state.job._id}`;
    const html = state.email?.html ?? '';
    assert.ok(html.includes(`href="https://callery.example.test:9443${exportPath.replace('&', '&amp;')}"`));
    assert.doesNotMatch(html, /download\.example\.test|part_1\.zip/);
    assert.equal(state.notificationLink, exportPath);
    assertTerminalLeaseReleased(state.job);
});

test('an instance without email still publishes the archive and creates a web export notification', async () => {
    const state = fixture();
    state.emailDisabled = true;
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'completed');
    assert.equal(state.emails, 0);
    assert.equal(state.notificationLink, `/settings?tab=export&exportId=${state.job._id}`);
});

test('an employee archive email sends the requester to the company page', async () => {
    const state = fixture({ requestedByAuthSubject: 'admin' });
    const requester = userFixture({ _id: new ObjectId(), authSubject: 'admin', role: 'admin', email: 'admin@example.test' });
    state.memory.collection('users').values.push(requester as unknown as Record<string, unknown>);
    const employeeId = state.memory.user()._id.toString();
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'completed');
    assert.equal(state.email?.to, requester.email);
    assert.ok(state.email?.html.includes(`href="https://callery.example.test:9443/admin/recordings?employeeId=${employeeId}&amp;exportId=${state.job._id}#employee-export"`));
});

test('duplicate processor entry points cannot generate the same pending archive twice', async () => {
    const state = fixture();
    await Promise.all([processExport(state.job._id.toString(), 'owner'), processExport(state.job._id.toString(), 'owner')]);
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.generationAttempts, 1);
    assert.equal(state.uploadCalls, 1);
    assertTerminalLeaseReleased(state.job);
});

test('cron can pass its claimed token without consuming another generation attempt', async () => {
    const state = fixture();
    const claim = await claimExportJob(state.job._id.toString(), 'owner');
    assert.ok(claim?.workerToken);
    await processExport(state.job._id.toString(), 'owner', 'a-different-token');
    assert.equal(state.uploadCalls, 0);
    assert.equal(state.job.workerToken, claim.workerToken);
    await processExport(state.job._id.toString(), 'owner', claim.workerToken);
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.generationAttempts, 1);
    assert.equal(state.uploadCalls, 1);
    assertTerminalLeaseReleased(state.job);
});

test('Worker generation checkpoints one ZIP then resumes with the same token and attempt', async () => {
    const state = fixture({ totalRecordings: 2 });
    const first = state.records[0];
    first.fileSize = PART_SIZE_LIMIT;
    state.records.push({ ...first, _id: new ObjectId(), fileSize: 15, recordedAt: new Date(first.recordedAt.getTime() + 1000) });
    const id = state.job._id.toString();
    const claim = await claimExportJob(id, 'owner');
    assert.ok(claim?.workerToken);
    const bucket = {} as WorkerMediaBucket; // Archive transport is covered separately.
    assert.equal(await processExport(id, 'owner', claim.workerToken, { bucket, onePart: true }), 'continue');
    assert.equal(state.job.status, 'processing');
    assert.equal(state.job.processedRecordings, 1);
    assert.equal(state.job.checkpoint.cursorId, first._id.toString());
    assert.equal(state.job.workerToken, claim.workerToken);
    assert.equal(state.uploadCalls, 1);

    await processExport(id, 'owner', claim.workerToken, { bucket, onePart: true, verifySavedParts: false });
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.processedRecordings, 2);
    assert.equal(state.job.generationAttempts, 1);
    assert.equal(state.uploadCalls, 2);
    assertTerminalLeaseReleased(state.job);
});

test('upload failures persist safe stage, transport and attempt details before releasing the terminal token', async () => {
    const state = fixture();
    state.upload = async () => { throw transportFailure(); };
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'failed');
    assert.equal(state.job.failure?.stage, 'archive-upload');
    assert.equal(state.job.failure?.code, 'transport');
    assert.equal(state.job.failure?.transportCode, 'ECONNRESET');
    assert.equal(state.job.failure?.retryable, true);
    assert.equal(state.job.failure?.generationAttempt, 1);
    assert.equal(state.job.failure?.partNumber, 1);
    assert.ok(state.job.failure?.occurredAt instanceof Date);
    assert.equal(state.job.processedRecordings, 0);
    assert.deepEqual(state.job.parts, []);
    assert.equal(JSON.stringify([state.job.failure, state.job.error, state.logs]).includes('private-storage-endpoint-and-secret'), false);
    assertTerminalLeaseReleased(state.job);
});

test('a late failed worker cannot overwrite or release its replacement worker', async () => {
    const state = fixture();
    const enteredFirst = deferred(), enteredSecond = deferred(), finishFirst = deferred(), finishSecond = deferred();
    const upload = state.upload;
    state.upload = async (...args) => {
        if (state.uploadCalls === 1) {
            enteredFirst.resolve();
            await finishFirst.promise;
            throw transportFailure();
        }
        enteredSecond.resolve();
        await finishSecond.promise;
        return upload(...args);
    };
    const first = processExport(state.job._id.toString(), 'owner');
    await enteredFirst.promise;
    const firstToken = state.job.workerToken;
    state.job.workerLeaseUntil = new Date(0);
    const second = processExport(state.job._id.toString(), 'owner');
    await enteredSecond.promise;
    const secondToken = state.job.workerToken;
    assert.notEqual(secondToken, firstToken);
    finishFirst.resolve();
    await first;
    assert.equal(state.job.status, 'processing');
    assert.equal(state.job.workerToken, secondToken);
    assert.equal(state.job.failure, undefined);
    assert.ok(state.job.workerLeaseUntil! > new Date());
    finishSecond.resolve();
    await second;
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.generationAttempts, 2);
    assert.equal(state.job.failure, undefined);
    assertTerminalLeaseReleased(state.job);
});

test('a failed generation can use the genuine manual requeue path and finish on its second attempt', async () => {
    const state = fixture();
    const upload = state.upload;
    state.upload = async (...args) => {
        if (state.uploadCalls === 1) throw transportFailure();
        return upload(...args);
    };
    const id = state.job._id.toString();
    await processExport(id, 'owner');
    assert.equal(state.job.status, 'failed');
    const failed = await getExportJob(id, 'owner');
    assert.ok(failed);
    let ownershipChecks = 0;
    await requeueFailedExport(failed, 'owner', state.db, async () => { ownershipChecks++; });
    assert.equal(ownershipChecks, 1);
    assert.equal(state.job.status, 'pending');
    assert.equal(state.job.generationAttempts, 1);
    await processExport(id, 'owner');
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.generationAttempts, 2);
    assert.equal(state.uploadCalls, 2);
    assert.equal(state.memory.collection('export_jobs').values.length, 1);
    assert.equal(state.job.failure, undefined);
    assert.equal(state.job.error, undefined);
    assert.equal(state.emails, 1);
    assertTerminalLeaseReleased(state.job);
    await processExport(id, 'owner');
    assert.equal(state.uploadCalls, 2);
});

test('email and in-app notification failures preserve a durably completed archive', async () => {
    const state = fixture();
    state.emailError = new Error('private-email-provider-message');
    state.notificationError = new Error('private-notification-database-message');
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.failure, undefined);
    assert.equal(state.job.error, undefined);
    assert.equal(state.job.generationAttempts, 1);
    assert.equal(state.job.parts.length, 1);
    assert.equal(state.emails, 1);
    assert.equal(state.notifications, 1);
    assert.equal(JSON.stringify(state.logs).includes('private-'), false);
    assertTerminalLeaseReleased(state.job);
});

test('source revision failures are terminal without uploading', async () => {
    const state = fixture();
    state.revision = 'source-changed';
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'failed');
    assert.equal(state.job.failure?.stage, 'validation');
    assert.equal(state.job.failure?.code, 'source-changed');
    assert.equal(state.job.failure?.retryable, false);
    assert.equal(state.uploadCalls, 0);
    assertTerminalLeaseReleased(state.job);
});

test('a recovered checkpoint verifies storage and finishes without regenerating acknowledged parts', async () => {
    const state = fixture({ status: 'processing', updatedAt: new Date(0), workerLeaseUntil: new Date(0), generationAttempts: 1 });
    const intent = addSavedCheckpoint(state);
    const originalExpiry = intent.expiresAt.getTime();
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'completed');
    assert.equal(state.job.generationAttempts, 2);
    assert.equal(state.uploadCalls, 0);
    assert.equal(state.job.processedRecordings, 1);
    assert.equal(state.job.parts[0].key, intent._id);
    assert.ok(intent.expiresAt.getTime() > originalExpiry);
    assert.equal(intent.expiresAt.getTime(), state.job.archiveExpiresAt!.getTime());
    assertTerminalLeaseReleased(state.job);
});

test('checkpoint HEAD transport errors retain the checkpoint stage and leave saved parts intact', async () => {
    const state = fixture();
    addSavedCheckpoint(state);
    state.headError = new TypeError('fetch failed', { cause: Object.assign(new Error('private-head-endpoint'), { code: 'ECONNRESET' }) });
    await processExport(state.job._id.toString(), 'owner');
    assert.equal(state.job.status, 'failed');
    assert.equal(state.job.failure?.stage, 'checkpoint');
    assert.equal(state.job.failure?.code, 'transport');
    assert.equal(state.job.failure?.transportCode, 'ECONNRESET');
    assert.equal(state.job.failure?.retryable, true);
    assert.equal(state.job.parts.length, 1);
    assert.equal(state.job.processedRecordings, 1);
    assert.equal(state.uploadCalls, 0);
    assert.equal(JSON.stringify(state.logs).includes('private-head-endpoint'), false);
    assertTerminalLeaseReleased(state.job);
});

test('source drift between Worker parts never publishes an inconsistent archive', async () => {
    for (const remove of [false, true]) {
        const state = fixture({ totalRecordings: 2 });
        state.records[0].fileSize = PART_SIZE_LIMIT;
        state.records.push({ ...state.records[0], _id: new ObjectId(), fileSize: 10 });
        const id = String(state.job._id);
        const options = { bucket: {} as WorkerMediaBucket, onePart: true };
        assert.equal(await processExport(id, 'owner', undefined, options), 'continue');
        if (remove) state.records.pop();
        state.revision = 'changed';
        await processExport(id, 'owner', state.job.workerToken, { ...options, verifySavedParts: false });
        assert.equal(state.job.status, 'failed');
        assert.equal(state.job.failure?.code, 'source-changed');
        assert.equal(state.emails + state.notifications, 0);
    }
});

test('a partial archive can be rebuilt once after missing audio is restored', async () => {
    const state = fixture();
    const upload = state.upload;
    state.upload = async (...args) => ({ ...await upload(...args), missingAudio: 1 });
    await processExport(String(state.job._id), 'owner');
    assert.equal(state.job.cacheEligible, false);
    assert.equal(state.job.parts[0].missingAudio, 1);
    assert.ok(state.job.parts[0].url);
    await requeueFailedExport(state.job, 'owner', state.db, async () => {});
    assert.equal(state.job.parts.length, 0);
    assert.equal(state.job.retainedParts?.[0].missingAudio, 1);
    assert.equal(state.job.processedRecordings, 0);
    state.upload = upload;
    await processExport(String(state.job._id), 'owner');
    assert.equal(state.job.cacheEligible, true);
    assert.equal(state.job.parts[0].missingAudio, undefined);
    assert.deepEqual(state.job.retainedParts, []);
    assert.equal(state.job.generationAttempts, 2);
});

test('a rebuild failure keeps the published generation and its original expiry', async () => {
    const state = fixture();
    const upload = state.upload;
    state.upload = async (...args) => ({ ...await upload(...args), missingAudio: 1 });
    const id = String(state.job._id);
    await processExport(id, 'owner');
    const original = structuredClone(state.job.parts);
    const deadline = +state.job.archiveExpiresAt;
    await requeueFailedExport(state.job, 'owner', state.db, async () => {});
    state.upload = async () => { throw transportFailure(); };
    await processExport(id, 'owner');
    assert.equal(state.job.status, 'failed');
    assert.equal(state.job.generationAttempts, 2);
    assert.deepEqual(state.job.retainedParts, original);
    assert.equal(+state.job.archiveExpiresAt, deadline);
    assert.ok(state.stored.has(original[0].key));
});

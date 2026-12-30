import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { ObjectId } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { INITIAL_SYSTEM_SETTINGS_ID } from '@/lib/db/system-settings-singleton';
import type { Scope } from './contracts';
import type { ApiActor } from './tokens';

// Keep the real profile, directory, file tree and notification queries. Only their
// Mongo connection is replaced, and only inside this isolated test module.
const key = Symbol.for('callery.test.personal');
const state = globalThis as typeof globalThis & { [key]: import('@/test/billing-fixtures').MemoryBillingDatabase };
const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@/lib/mongodb' && /\/(notifications|contacts\/read|users\/(profile|lookup)|recordings\/file-folders)\.ts$/.test(context.parentURL ?? '')) {
        const source = `export const Collections=${JSON.stringify(Collections)};
            export async function getMongoDb() { return globalThis[Symbol.for('callery.test.personal')]; }`;
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { handlePersonal } = await import('./personal');
hook.deregister();
const { clone, MemoryBillingDatabase, userFixture } = await import('@/test/billing-fixtures');

const now = new Date('2026-05-15T13:14:15.123Z');
const user = userFixture({
    googleSync: { status: 'completed', lastSyncedAt: now, lastImportedCount: 1,
        refreshTokenCiphertext: 'synthetic-confidential', attemptId: 'synthetic-attempt', lastError: 'synthetic-internal' },
});
const other = userFixture({ authSubject: 'other' });
const contactId = new ObjectId();
const otherId = new ObjectId();

test.beforeEach(() => {
    state[key] = new MemoryBillingDatabase();
    state[key].collection(Collections.USERS).values.push({ ...clone(user) }, { ...clone(other) });
});

function contactsTable(t: TestContext) {
    // The shared in-memory fixture supports limit but has no skip method.
    const table = state[key].collection(Collections.CONTACTS);
    const find = table.find.bind(table);
    t.mock.method(table, 'find', (filter: Record<string, unknown>) => {
        const cursor = find(filter);
        return Object.assign(cursor, { skip(skip: number) { assert.equal(skip, 0); return cursor; } });
    });
    return table;
}

function request(scopes: Scope[], resource: string, body?: unknown, account = user) {
    const actor: ApiActor = { user: account, principal: { kind: 'oauth', owner: account.authSubject, scopes, issuedAt: now,
        expiresAt: null, connectionId: 'synthetic', credentialId: 'synthetic' } };
    const path = resource.split('?')[0].split('/');
    const req = new Request(`https://example.test/api/v1/${resource}`,
        body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
    return handlePersonal(actor, path, req);
}

test('personal endpoints require their own scopes, including both recording permissions for exports', async () => {
    const denied = { status: 403, code: 'insufficient_scope' };
    for (const path of ['dashboard', 'providers', 'files', 'contacts', `contacts/${contactId}`, 'preferences', 'notifications']) {
        await assert.rejects(request(['company:recordings:read'], path), denied);
    }
    for (const path of ['contacts/sync', 'contacts/disconnect', 'notifications/read', 'notifications/clear', 'preferences']) {
        await assert.rejects(request(['contacts:read', 'recordings:read'], path, {}), denied);
    }
    const required: Scope[] = ['archive:export', 'recordings:read', 'recordings:download'];
    for (const omitted of required) {
        const partial = required.filter(scope => scope !== omitted);
        await assert.rejects(request(partial, 'exports'), denied);
        await assert.rejects(request(partial, 'exports', {}), denied);
    }
    await assert.rejects(request(required, 'exports', { targetUserId: other.authSubject }), { code: 'invalid_request' });
});

test('settings changes stay with the credential owner and apply separate retention and processing checks', async () => {
    const scopes: Scope[] = ['account:settings'];
    const storage = { storageSettings: { deletionPolicy: '6m' } };
    const processing = { transcriptionSettings: { autoTranscribe: true } };
    await assert.rejects(request(scopes, 'preferences', { owner: other.authSubject }), { code: 'invalid_request' });
    await assert.rejects(request(scopes, 'preferences', storage), { code: 'insufficient_scope' });
    await assert.rejects(request(scopes, 'preferences', processing), { code: 'insufficient_scope' });
    const response = await request([...scopes, 'recordings:delete', 'recordings:transcribe'], 'preferences?owner=other', {
        ...storage, ...processing, notificationSettings: { activityDigest: 'weekly' },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(response)), {
        firstName: user.firstName, lastName: user.lastName, phoneNumber: user.phoneNumber, email: user.email,
        activityDigest: 'weekly', retention: '6m', company: false, processing: { autoTranscribe: true },
    });
    assert.equal(state[key].user().notificationSettings.activityDigest, 'weekly');
    assert.deepEqual(state[key].collection(Collections.USERS).values[1], other);
});

test('company preferences reflect effective policy and block personal overrides even with all scopes', async () => {
    state[key].collection(Collections.SYSTEM_SETTINGS).values.push({ _id: INITIAL_SYSTEM_SETTINGS_ID,
        team: { enabled: true, retentionPolicy: '3m', transcriptionMode: 'automatic', transcriptionProvider: 'soniox' } });
    const scopes: Scope[] = ['account:settings', 'recordings:transcribe', 'recordings:delete'];
    assert.deepEqual(await request(scopes, 'preferences'), {
        firstName: user.firstName, lastName: user.lastName, phoneNumber: user.phoneNumber, email: user.email,
        activityDigest: 'off', company: true, retention: '3m', processing: { autoTranscribe: true, defaultProvider: 'soniox' },
    });
    for (const body of [{ storageSettings: { deletionPolicy: '1y' } }, { transcriptionSettings: { autoTranscribe: false } }]) {
        await assert.rejects(request(scopes, 'preferences', body), { code: 'policy_conflict', status: 409 });
    }
});

test('a mobile processing toggle preserves the chosen fallback and a provider switch resets the old model', async () => {
    const scopes: Scope[] = ['account:settings', 'recordings:transcribe'];
    const settings = { autoTranscribe: true, defaultProvider: 'gemini', defaultModel: 'custom-gemini', longRecordingProvider: 'soniox' };
    state[key].collection(Collections.USERS).values[0].transcriptionSettings = { ...settings };
    const off = await request(scopes, 'preferences', { transcriptionSettings: { autoTranscribe: false } });
    assert.ok(off && typeof off === 'object' && 'processing' in off);
    assert.deepEqual(off.processing, { ...settings, autoTranscribe: false });
    const changed = await request(scopes, 'preferences', {
        transcriptionSettings: { defaultProvider: 'elevenlabs', defaultModel: '', longRecordingProvider: 'none' },
    });
    assert.ok(changed && typeof changed === 'object' && 'processing' in changed);
    assert.deepEqual(changed.processing, {
        autoTranscribe: false, defaultProvider: 'elevenlabs', defaultModel: '', longRecordingProvider: 'none',
    });
});

test('contacts allow retry for a stalled attempt without claiming an active publication', async t => {
    contactsTable(t);
    const stalled = { ...user, googleSync: { ...user.googleSync, status: 'syncing' as const, lastAttemptAt: new Date(0) } };
    const publishing = { ...stalled, googleSync: { ...stalled.googleSync, publishingUntil: new Date(Date.now() + 60_000) } };
    for (const account of [stalled, publishing]) {
        const page = await request(['contacts:read'], 'contacts', undefined, account);
        const { sync } = JSON.parse(JSON.stringify(page));
        assert.equal(sync.status, account === stalled ? 'failed' : 'syncing');
        assert.equal(sync.connected, true);
        assert.equal(account.googleSync.status, 'syncing');
    }
});

test('contact list and detail omit sync credentials and hide other accounts', async t => {
    const table = contactsTable(t);
    const exposed = { name: 'Test contact', phoneNumbers: ['123'], email: 'sample@example.test',
        jobTitle: 'Tester', company: 'Example', totalRecordings: 1, lastRecordingAt: now };
    table.values.push({ ...exposed, authSubject: user.authSubject, _id: contactId, googleContactId: 'synthetic-private' },
        { ...exposed, authSubject: other.authSubject, _id: otherId });
    const scopes: Scope[] = ['contacts:read'];
    const contact = { id: contactId.toString(), ...exposed };
    assert.deepEqual(await request(scopes, `contacts/${contactId}`), contact);
    const page = await request(scopes, 'contacts?owner=other&limit=40');
    assert.deepEqual(JSON.parse(JSON.stringify(page)), {
        contacts: [{ ...contact, lastRecordingAt: now.toISOString() }], totalCount: 1,
        sync: { status: 'completed', lastSyncedAt: now.toISOString(), lastImportedCount: 1, connected: true },
    });
    await assert.rejects(request(scopes, `contacts/${otherId}`), { code: 'not_found' });
    await assert.rejects(request(scopes, `contacts/${new ObjectId()}`), { code: 'not_found' });
    for (const path of ['contacts/bad', 'contacts?skip=-1', 'contacts?limit=101']) {
        await assert.rejects(request(scopes, path), { code: 'invalid_query' });
    }
});

test('file browsing rejects malformed and cross-folder cursors and returns only active owned rows', async () => {
    const scopes: Scope[] = ['recordings:read'];
    const path = `files?folder=contact-${contactId}&folder=2026&folder=05`;
    const cursor = Buffer.from(JSON.stringify({ path: [], id: 'another', name: 'Example', lastModified: now })).toString('base64url');
    for (const bad of ['files?cursor=', 'files?cursor=bad', 'files?folder=invalid', `${path}&cursor=${cursor}`]) {
        await assert.rejects(request(scopes, bad), { status: 400, code: 'invalid_query' });
    }
    const row = { _id: new ObjectId(), authSubject: user.authSubject, contactId, contactName: 'Example',
        recordedAt: now, fileSize: 32, r2Key: 'synthetic-internal' };
    state[key].collection(Collections.RECORDINGS).values.push(row,
        { ...row, _id: new ObjectId(), isArchived: true }, { ...row, _id: new ObjectId(), authSubject: other.authSubject });
    const page = await request(scopes, `${path}&owner=other`);
    assert.ok(page && typeof page === 'object' && 'items' in page);
    assert.deepEqual(page.items, [{ id: `file-${row._id}`, name: 'Example', type: 'file',
        recordingId: row._id.toString(), size: '32 B', lastModified: now.toISOString() }]);
    const missing = await request(scopes, `files?folder=contact-${otherId}`);
    assert.deepEqual(missing, { folders: [{ id: 'root', name: 'Home' }], items: [], folderExists: false, nextCursor: null });
});

test('inbox cursors and mutation shapes are validated, and another user’s receipt stays untouched', async () => {
    const scopes: Scope[] = ['notifications:manage'];
    for (const cursor of ['', 'bad', `2026-02-31T00:00:00.000Z_${contactId}`]) {
        await assert.rejects(request(scopes, `notifications?cursor=${cursor}`), { code: 'invalid_query', status: 400 });
    }
    const table = state[key].collection(Collections.NOTIFICATIONS);
    const notice = { _id: new ObjectId(), userId: user._id, type: 'info', isRead: false, title: 'Example',
        message: 'Test notice', eventKey: 'private-event', link: 'https://outside.example/', createdAt: now };
    table.values.push(notice, { ...notice, _id: otherId, userId: other._id });
    const page = await request(scopes, `notifications?userId=${other._id}`);
    assert.deepEqual(JSON.parse(JSON.stringify(page)), {
        notifications: [{ id: notice._id.toString(), type: 'info', title: 'Example', message: 'Test notice',
            isRead: false, createdAt: now.toISOString() }], unreadCount: 1, nextCursor: null,
    });
    for (const body of [{}, { id: 'invalid' }, { all: true, userId: other._id }, { all: true, id: notice._id }]) {
        await assert.rejects(request(scopes, 'notifications/read', body), { code: 'invalid_request' });
    }
    for (const body of [{}, { confirm: false }, { confirm: true, userId: other._id }]) {
        await assert.rejects(request(scopes, 'notifications/clear', body), { code: 'invalid_request' });
    }
    await request(scopes, 'notifications/read', { id: otherId });
    await request(scopes, 'notifications/read', { id: notice._id });
    assert.deepEqual(table.values.map(row => row.isRead), [true, false]);
    let removedFrom: unknown;
    Object.assign(table, { async deleteMany(filter: unknown) { removedFrom = filter; } });
    await request(scopes, `notifications/clear?userId=${other._id}`, { confirm: true });
    assert.deepEqual(removedFrom, { userId: user._id });
});

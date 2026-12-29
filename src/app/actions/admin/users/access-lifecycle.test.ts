import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import { contractFixture, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { oauthAccountActive } from '@/lib/integrations/oauth-state';
import { credentialSurvivesRevocation } from '@/lib/account-access';
import type { User } from '@/lib/db/types';
import type { ApiToken } from '@/lib/integrations/tokens';

type Row = Record<string, unknown>;
type State = { memory: MemoryBillingDatabase; actor: AsyncLocalStorage<string>; failTable?: string; logged: string[]; requireAdmin(): Promise<User> };
const key = Symbol.for('callery.test.admin-access-lifecycle');
const shared = globalThis as typeof globalThis & { [key]: State };
const s = `globalThis[Symbol.for('callery.test.admin-access-lifecycle')]`;
const databaseSource = `export const Collections={USERS:'users',RECORDINGS:'recordings',SYSTEM_SETTINGS:'system_settings'};export async function getMongoDb(){return ${s}.memory.asDb();}`;
const hooks = registerHooks({ resolve(specifier, context, next) {
    const parent = context.parentURL || '';
    let source: string | undefined;
    if (specifier === '@/lib/mongodb' || parent.endsWith('/lib/team-policy.ts') && specifier === './mongodb') source = databaseSource;
    if (parent.endsWith('/admin/users/mutations.ts')) {
        if (specifier === '@/lib/admin-auth') source = `export async function requireCurrentAdmin(){return ${s}.requireAdmin();}export function parseObjectId(value){return ${s}.memory.collection('users').values.find(u=>String(u._id)===value)?._id;}`;
        if (specifier === '@/app/actions/audit-log') source = `export async function logAdminAction(_actor,action){${s}.logged.push(action);}`;
        if (specifier === './shared') source = 'export function revalidateAdminUsers(){}';
        if (specifier === '@/lib/db/users/soft-delete') source = 'export function buildRestoreDeadline(now){return new Date(now.getTime()+30*86400000);}export async function hardDeleteUserData(){throw new Error("Unexpected fixture purge");}';
    }
    if (parent.endsWith('/lib/team-policy.ts')) {
        if (specifier === './db/users') source = `export async function getSystemSettings(){return ${s}.memory.asDb().collection('system_settings').findOne({});}export async function findUserByAuthSubject(subject){return ${s}.memory.asDb().collection('users').findOne({authSubject:subject});}`;
        if (specifier === './db/recordings') source = 'export async function getRecordingById(){return null;}';
        if (specifier === './db/recordings/hydrate-contacts') source = 'export async function hydrateRecordingContacts(_owner,rows){return rows;}';
    }
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : next(specifier, context);
} });
const { updateUserLimitsMutation, updateUserUsageMutation, deleteUserMutation, restoreUserMutation, updateUserRoleMutation, toggleUserStatusMutation } = await import('./mutations');
const { tokenIsActive } = await import('@/lib/integrations/tokens');
hooks.deregister();

function setup(extraAdmin = false) {
    const memory = new MemoryBillingDatabase();
    const collection = memory.collection.bind(memory);
    const state: State = { memory, actor: new AsyncLocalStorage(), logged: [], async requireAdmin() {
        const admin = await memory.asDb().collection<User>('users').findOne({ authSubject: state.actor.getStore() });
        if (!admin || admin.role !== 'admin' || admin.disabled || admin.softDelete?.isDeleted) throw new Error('Unauthorized');
        return admin;
    } };
    memory.collection = name => {
        const rows = collection(name);
        const updateOne = rows.updateOne.bind(rows);
        Object.assign(rows, {
            async deleteMany(filter: Row) {
                const ids = new Set((await rows.find(filter).toArray()).map(row => String(row._id)));
                rows.values = rows.values.filter(row => !ids.has(String(row._id)));
                return { deletedCount: ids.size };
            },
            async updateOne(filter: Row, patch: Row, options?: { upsert?: boolean }) {
                const max = patch.$max as Row | undefined;
                if (max) {
                    const old = await rows.findOne(filter);
                    const values = Object.fromEntries(Object.entries(max).filter(([field, value]) => !old?.[field] || Number(old[field]) < Number(value)));
                    patch = { ...patch, $set: { ...patch.$set as Row, ...values } };
                }
                return updateOne(filter, patch, options);
            },
            async updateMany(filter: Row, patch: Row) {
                if (state.failTable === name) throw new Error('Synthetic credential cleanup failure');
                const candidates = await rows.find(filter).toArray();
                for (const row of candidates) await rows.updateOne({ _id: row._id }, patch);
                return { matchedCount: candidates.length, modifiedCount: candidates.length };
            },
        });
        return rows;
    };
    const admin = userFixture({ authSubject: new ObjectId().toString(), email: 'bootstrap@example.test', role: 'admin' });
    const member = userFixture({ authSubject: new ObjectId().toString(), role: 'user' });
    memory.collection('users').values.push(admin as unknown as Row, member as unknown as Row);
    if (extraAdmin) memory.collection('users').values.push(userFixture({ authSubject: new ObjectId().toString(), role: 'admin' }) as unknown as Row);
    memory.collection('system_settings').values.push({ _id: new ObjectId(), team: { enabled: false } });
    shared[key] = state;
    const run = <T>(actor: User, work: () => Promise<T>) => state.actor.run(actor.authSubject, work);
    return { state, memory, admin, member, run };
}

test('personal and bootstrap administrators cannot remove the last active admin through any admin action', async () => {
    for (const action of ['role', 'status', 'delete']) {
        const f = setup();
        f.memory.collection('users').values.push(
            userFixture({ role: 'admin', disabled: true }) as unknown as Row,
            userFixture({ role: 'admin', teamInvitationPending: true }) as unknown as Row,
        );
        await assert.rejects(f.run(f.admin, () => action === 'role' ? updateUserRoleMutation(f.admin._id.toString(), 'user')
            : action === 'status' ? toggleUserStatusMutation(f.admin._id.toString(), true) : deleteUserMutation(f.admin._id.toString())), /Keep at least one active administrator/);
        assert.equal(f.memory.user().role, 'admin');
        assert.equal(f.memory.user().disabled, undefined);
        assert.equal(f.memory.user().softDelete, undefined);
        assert.deepEqual(f.state.logged, []);
    }
});

test('concurrent admin removals cannot remove both administrators', async () => {
    const f = setup(true);
    const other = f.memory.collection('users').values[2] as unknown as User;
    const results = await Promise.allSettled([
        f.run(f.admin, () => toggleUserStatusMutation(f.admin._id.toString(), true)),
        f.run(other, () => deleteUserMutation(other._id.toString())),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(await f.memory.asDb().collection('users').countDocuments({ role: 'admin', disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true } }), 1);
});

test('soft-delete and restoration preserve the archive and permanently revoke every old credential', async () => {
    const f = setup();
    const owner = f.member.authSubject, before = new Date(Date.now() - 10_000);
    const token = { _id: 'token', owner, createdAt: before, credentialIssuedAt: before, expiresAt: null };
    f.memory.collection('integration_tokens').values.push(token);
    f.memory.collection('session').values.push({ _id: 'string-session', userId: owner }, { _id: 'object-session', userId: new ObjectId(owner) });
    for (const table of ['integration_oauth_connections', 'recording_shares']) f.memory.collection(table).values.push({ _id: table, owner, createdAt: before });
    for (const table of ['oauthAccessToken', 'oauthRefreshToken', 'oauthConsent']) f.memory.collection(table).values.push({ _id: table, userId: owner });
    f.memory.collection('integration_uploads').values.push({ _id: 'upload', owner, state: 'uploading' });
    f.memory.collection('recordings').values.push({ _id: 'recording', authSubject: owner, r2Key: 'synthetic/audio.wav' });
    await f.run(f.admin, () => deleteUserMutation(f.member._id.toString()));
    assert.equal(f.memory.collection('session').values.length, 0);
    assert.equal(f.memory.collection('oauthConsent').values.length, 0);
    for (const table of ['integration_tokens', 'integration_oauth_connections', 'recording_shares']) assert.ok(f.memory.collection(table).values[0].revokedAt, table);
    assert.equal(f.memory.collection('integration_uploads').values[0].state, 'cancelled');
    assert.equal(f.memory.collection('recordings').values.length, 1);
    await f.run(f.admin, () => restoreUserMutation(f.member._id.toString()));
    const restored = (await f.memory.asDb().collection<User>('users').findOne({ authSubject: owner }))!;
    assert.equal(restored.disabled, false);
    assert.equal(restored.softDelete, undefined);
    assert.equal(credentialSurvivesRevocation(before, restored.accessRevokedAt), false);
    assert.equal(tokenIsActive(token as ApiToken, restored), false);
    assert.equal(oauthAccountActive(restored, before), false);
    const fresh = new Date(restored.accessRevokedAt!.getTime() + 1);
    assert.equal(tokenIsActive({ ...token, revokedAt: undefined, credentialIssuedAt: fresh } as ApiToken, restored), true);
    assert.equal(oauthAccountActive(restored, fresh), true);
    assert.equal(f.memory.collection('recordings').values.length, 1);
});

test('partial cleanup and restore retries fail closed, including legacy deletions and previously disabled accounts', async () => {
    const f = setup();
    f.state.failTable = 'recording_shares';
    await assert.rejects(f.run(f.admin, () => deleteUserMutation(f.member._id.toString())), /cleanup failure/);
    await assert.rejects(f.run(f.admin, () => restoreUserMutation(f.member._id.toString())), /cleanup failure/);
    let member = (await f.memory.asDb().collection<User>('users').findOne({ _id: f.member._id }))!;
    assert.equal(member.disabled, true); assert.equal(member.softDelete?.isDeleted, true); assert.ok(member.accessRevokedAt);
    f.state.failTable = undefined;
    await f.run(f.admin, () => restoreUserMutation(f.member._id.toString()));
    member = (await f.memory.asDb().collection<User>('users').findOne({ _id: f.member._id }))!;
    assert.equal(member.disabled, false); assert.equal(member.softDelete, undefined);
    await f.memory.asDb().collection('users').updateOne({ _id: f.member._id }, { $set: { disabled: true, softDelete: {
        isDeleted: true, deletedAt: new Date(Date.now() - 1000), restoreUntil: new Date(Date.now() + 60_000), previousDisabled: true,
    } }, $unset: { accessRevokedAt: '' } });
    await f.run(f.admin, () => restoreUserMutation(f.member._id.toString()));
    member = (await f.memory.asDb().collection<User>('users').findOne({ _id: f.member._id }))!;
    assert.equal(member.disabled, true); assert.equal(member.softDelete, undefined); assert.ok(member.accessRevokedAt);
});

test('a restore at expiry declines without requesting deletion', async () => {
    const f = setup();
    const expired = { isDeleted: true, deletedAt: new Date(0), restoreUntil: new Date(), previousDisabled: false };
    await f.memory.asDb().collection('users').updateOne({ _id: f.member._id }, { $set: { disabled: true, softDelete: expired } });
    await assert.rejects(f.run(f.admin, () => restoreUserMutation(f.member._id.toString())), /window has expired/);
    assert.deepEqual(f.state.logged, []);
    assert.deepEqual((await f.memory.asDb().collection('users').findOne({ _id: f.member._id }))?.softDelete, expired);
});

test('a paid contract blocks direct edits to quotas and usage without a success audit', async () => {
    const f = setup();
    const id = f.member._id.toString();
    await f.memory.asDb().collection('users').updateOne({ _id: f.member._id }, { $set: { localBilling: contractFixture() } });
    await assert.rejects(f.run(f.admin, () => updateUserLimitsMutation(id, { storageAllocation: 12, transcriptionAllocation: 15 })), /paid contract/);
    await assert.rejects(f.run(f.admin, () => updateUserUsageMutation(id, { storageUsed: { expected: 1, value: 0 } })), /paid contract/);
    assert.deepEqual(f.state.logged, []);
});

test('Internal limits cannot be capped through the numeric editor and expired grant usage edits target the current month', async t => {
    const before = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (before === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = before; });
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2028-04-02') });
    const f = setup(), id = f.member._id.toString();
    const users = f.memory.asDb().collection<User>('users'), key = { _id: f.member._id };
    const grantedAt = new Date('2028-01-31');
    await users.updateOne(key, { $set: { planKey: 'internal', billingEntitlement: { source: 'admin', grantedAt } } });
    await assert.rejects(f.run(f.admin, () => updateUserLimitsMutation(id, { storageAllocation: 10, transcriptionAllocation: 10 })), /unlimited/);
    await users.updateOne(key, { $set: { planKey: 'standard', grantTranscriptionStart: grantedAt, transcriptionUsed: 60 } });
    const edit = (expected: number) => f.run(f.admin, () => updateUserUsageMutation(id, { transcriptionUsed: { expected, value: 30 } }));
    await assert.rejects(edit(60), /Usage changed/);
    await edit(0);
    const member = await users.findOne(key);
    assert.equal(member?.transcriptionUsed, 30);
    assert.deepEqual(member?.grantTranscriptionStart, new Date('2028-03-31'));
});

test('a bootstrap administrator cannot be demoted until the deployment setting is removed', async t => {
    const f = setup(true);
    const previous = process.env.ADMIN_EMAILS;
    t.after(() => { if (previous === undefined) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS = previous; });
    process.env.ADMIN_EMAILS = f.admin.email.toUpperCase();
    await assert.rejects(f.run(f.admin, () => updateUserRoleMutation(f.admin._id.toString(), 'user')), /ADMIN_EMAILS/);
    assert.deepEqual(f.state.logged, []);
});

test('usage changes reject fractions and stale edits and preserve the other live counter', async () => {
    const f = setup();
    const id = f.member._id.toString();
    const users = f.memory.asDb().collection<User>('users');
    const key = { _id: f.member._id };
    await users.updateOne(key, { $set: { storageUsed: 60, transcriptionUsed: 20 } });
    const editTime = (value: number) => f.run(f.admin, () => updateUserUsageMutation(id, { transcriptionUsed: { expected: 20, value } }));
    assert.equal((await editTime(0.5))?.success, false);
    assert.equal(f.state.logged.length, 0);
    await users.updateOne(key, { $inc: { storageUsed: 15 } });
    await editTime(5);
    assert.equal((await users.findOne(key))?.storageUsed, 75);
    await assert.rejects(editTime(10), /Usage changed/);
    await users.updateOne(key, { $inc: { transcriptionUsed: 15 } });
    await f.run(f.admin, () => updateUserUsageMutation(id, { storageUsed: { expected: 75, value: 50 } }));
    assert.equal((await users.findOne(key))?.transcriptionUsed, 20);
    assert.equal((await users.findOne(key))?.storageUsed, 50);
    assert.equal(f.state.logged.length, 2);
});

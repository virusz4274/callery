import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { claimContactPublication, GoogleSyncConflictError } from './sync-attempt';

const memory = new MemoryBillingDatabase();
const symbol = Symbol.for('callery.test.sync-attempt');
(globalThis as typeof globalThis & { [symbol]: MemoryBillingDatabase })[symbol] = memory;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@/lib/mongodb' && context.parentURL?.endsWith('/start-contacts-sync.ts')) {
        const source = `export const Collections = { USERS: 'users' };
            export async function getMongoDb() { return globalThis[Symbol.for('callery.test.sync-attempt')]; }`;
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { prepareGoogleContactsSync, markGoogleContactsSyncFailed, disconnectGoogleContactsWithDependencies,
    updateGoogleSyncState, recoverStaleGoogleSync } = await import('./start-contacts-sync');
hook.deregister();

test('only one manual contact sync can start, disconnect fences its publication and later status writes', async () => {
    const user = userFixture({ googleSync: { status: 'completed', connectedAt: new Date(), scopes: ['sample'] } });
    memory.collection('users').values.push({ ...user });
    const expected = { ...user.googleSync };
    const attempts = await Promise.allSettled(['one', 'two'].map(id => prepareGoogleContactsSync('owner', {}, id, expected)));
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    const old = memory.user().googleSync.attemptId!;
    assert.ok(old);
    const disconnect = () => disconnectGoogleContactsWithDependencies('owner', {
        findUserByAuthSubject: async () => memory.user() as never,
        readStoredGoogleRefreshToken: () => null, getOAuth2Client: () => assert.fail('Unexpected provider call'),
        updateGoogleSyncState,
    });
    await disconnect();
    assert.deepEqual(memory.user().googleSync, { status: 'not_connected' });
    await assert.rejects(claimContactPublication(memory.asDb(), 'owner', old), GoogleSyncConflictError);
    await prepareGoogleContactsSync('owner', {}, 'new', { ...memory.user().googleSync });
    await markGoogleContactsSyncFailed('owner', 'Previous failure', old);
    assert.equal(memory.user().googleSync.attemptId, 'new');
    assert.equal(memory.user().googleSync.status, 'syncing');
    await claimContactPublication(memory.asDb(), 'owner', 'new');
    await assert.rejects(disconnect(), GoogleSyncConflictError);
    memory.user().googleSync.lastAttemptAt = new Date(0);
    assert.equal(await recoverStaleGoogleSync('owner', memory.user().googleSync), false);
    memory.user().googleSync.publishingUntil = new Date(0);
    assert.equal(await recoverStaleGoogleSync('owner', memory.user().googleSync), true);
    assert.equal(memory.user().googleSync.status, 'failed');
});

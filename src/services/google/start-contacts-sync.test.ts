import test from 'node:test';
import assert from 'node:assert/strict';

import { ensureTestEnv } from '@/test/env-test-setup';

ensureTestEnv();

test('startGoogleContactsSync schedules background sync after preparing state', async () => {
    const { startGoogleContactsSyncWithDependencies } = await import('@/services/google/start-contacts-sync');
    const scheduled: string[] = [];
    const prepared: Array<{ authSubject: string; refreshToken?: string; scopes?: string[]; expiryDate?: number }> = [];
    const fakeClient = {
        getToken: async () => ({
            tokens: {
                refresh_token: 'fresh-token',
                expiry_date: 1_234,
                scope: 'scope-a scope-b',
            },
        }),
        setCredentials: () => {},
    };

    const result = await startGoogleContactsSyncWithDependencies('oauth-code', {
        getOAuth2Client: () => fakeClient as never,
        getAuthSubjectFromSession: async () => 'user-1',
        findUserByAuthSubject: async () => ({
            authSubject: 'user-1',
            googleSync: { status: 'completed' },
        } as never),
        readStoredGoogleRefreshToken: () => null,
        prepareGoogleContactsSync: async (authSubject, credentials) => {
            prepared.push({
                authSubject,
                refreshToken: credentials.refreshToken,
                scopes: credentials.scopes,
                expiryDate: credentials.expiryDate,
            });
        },
        scheduleGoogleContactsSyncInBackground: (authSubject) => {
            scheduled.push(authSubject);
        },
        recoverStaleGoogleSync: async () => false,
    });

    assert.deepEqual(result, { success: true, message: 'Sync started in background.' });
    assert.deepEqual(prepared, [{
        authSubject: 'user-1',
        refreshToken: 'fresh-token',
        scopes: ['scope-a', 'scope-b'],
        expiryDate: 1_234,
    }]);
    assert.deepEqual(scheduled, ['user-1']);
});

test('startGoogleContactsSync rejects duplicate active syncs', async () => {
    const { startGoogleContactsSyncWithDependencies } = await import('@/services/google/start-contacts-sync');
    const result = await startGoogleContactsSyncWithDependencies('oauth-code', {
        getOAuth2Client: () => ({
            getToken: async () => ({ tokens: {} }),
            setCredentials: () => {},
        }) as never,
        getAuthSubjectFromSession: async () => 'user-1',
        findUserByAuthSubject: async () => ({
            authSubject: 'user-1',
            googleSync: { status: 'syncing' },
        } as never),
        readStoredGoogleRefreshToken: () => 'stored-token',
        prepareGoogleContactsSync: async () => {
            throw new Error('should not prepare sync');
        },
        scheduleGoogleContactsSyncInBackground: () => {
            throw new Error('should not schedule sync');
        },
        recoverStaleGoogleSync: async () => false,
    });

    assert.deepEqual(result, {
        success: false,
        error: 'Google Contacts sync is already in progress.',
    });
});

test('startGoogleContactsSync recovers stale syncing state before scheduling a new sync', async () => {
    const { startGoogleContactsSyncWithDependencies } = await import('@/services/google/start-contacts-sync');
    const scheduled: string[] = [];
    const recovered: string[] = [];

    const result = await startGoogleContactsSyncWithDependencies('oauth-code', {
        getOAuth2Client: () => ({
            getToken: async () => ({ tokens: { refresh_token: 'fresh-token' } }),
            setCredentials: () => {},
        }) as never,
        getAuthSubjectFromSession: async () => 'user-1',
        findUserByAuthSubject: async () => ({
            authSubject: 'user-1',
            googleSync: { status: 'syncing' },
        } as never),
        readStoredGoogleRefreshToken: () => 'stored-token',
        prepareGoogleContactsSync: async () => {},
        scheduleGoogleContactsSyncInBackground: (authSubject) => {
            scheduled.push(authSubject);
        },
        recoverStaleGoogleSync: async (authSubject) => {
            recovered.push(authSubject);
            return true;
        },
    });

    assert.deepEqual(result, { success: true, message: 'Sync started in background.' });
    assert.deepEqual(recovered, ['user-1']);
    assert.deepEqual(scheduled, ['user-1']);
});

test('disconnectGoogleContacts clears stored Google credentials and keeps the disconnect non-blocking when revoke fails', async () => {
    const { disconnectGoogleContactsWithDependencies } = await import('@/services/google/start-contacts-sync');
    const updates: Array<Record<string, unknown>> = [];

    const result = await disconnectGoogleContactsWithDependencies('user-1', {
        findUserByAuthSubject: async () => ({
            authSubject: 'user-1',
            googleSync: {
                status: 'completed',
                lastSyncedAt: new Date('2026-03-20T00:00:00.000Z'),
                lastImportedCount: 12,
            },
        } as never),
        readStoredGoogleRefreshToken: () => 'stored-token',
        getOAuth2Client: () => ({
            revokeToken: async () => {
                throw new Error('revoke failed');
            },
        }) as never,
        updateGoogleSyncState: async (_authSubject, patch) => {
            updates.push(patch as Record<string, unknown>);
            return {} as never;
        },

    });

    assert.deepEqual(result, { success: true });
    assert.equal(updates[0].status, 'not_connected');
    assert.equal(updates[0].refreshToken, null);
    assert.equal(updates[0].lastError, null);

});

test('runGoogleContactsSync updates sync state after a successful import', async () => {
    const { runGoogleContactsSyncWithDependencies } = await import('@/services/google/start-contacts-sync');
    const updates: Array<Record<string, unknown>> = [];
    const fakeClient = {
        credentials: {
            expiry_date: 9_999,
        },
        setCredentials: (credentials: Record<string, unknown>) => {
            updates.push({ credentials });
        },
    };

    await runGoogleContactsSyncWithDependencies('user-1', {
        findUserByAuthSubject: async () => ({
            authSubject: 'user-1',
            googleSync: {
                status: 'syncing', attemptId: 'current', scopes: ['scope-a'],
                tokenExpiresAt: new Date('2026-03-20T00:00:00.000Z'),
            },
        } as never),
        readStoredGoogleRefreshToken: () => 'stored-token',
        getOAuth2Client: () => fakeClient as never,
        syncContactsBackground: async (authSubject, client) => {
            assert.equal(authSubject, 'user-1');
            assert.equal(client, fakeClient);
            return {
                importedCount: 42,
                duplicatePhoneIssues: [
                    { phoneNumber: '+919353096358', names: ['Deon M Sebastian', 'Deon Pc Customer'] },
                ],
            };
        },
        updateGoogleSyncState: async (_authSubject, patch) => {
            updates.push(patch as Record<string, unknown>);
            return {} as never;
        },
    }, 'current');

    assert.deepEqual(updates[0], {
        credentials: {
            refresh_token: 'stored-token',
        },
    });
    assert.equal(updates[1].status, 'completed');
    assert.equal(updates[1].lastImportedCount, 42);
    assert.equal('refreshToken' in updates[1], false);
    assert.equal(updates[1].lastError, null);
    assert.deepEqual(updates[1].scopes, ['scope-a']);
    assert.equal(updates[1].duplicatePhoneIssueCount, 1);
    assert.deepEqual(updates[1].duplicatePhoneIssues, [
        { phoneNumber: '+919353096358', names: ['Deon M Sebastian', 'Deon Pc Customer'] },
    ]);
    assert.ok(updates[1].duplicatePhoneIssueDetectedAt instanceof Date);
    assert.ok(updates[1].lastSyncedAt instanceof Date);
    assert.ok(updates[1].tokenExpiresAt instanceof Date);
});


test('Contacts registers one deferred callback before starting provider work', async () => {
    const { scheduleGoogleContactsSyncInBackground } = await import('@/services/google/start-contacts-sync');
    const callbacks: Array<() => unknown> = [];
    const calls: string[] = [];
    scheduleGoogleContactsSyncInBackground('owned-user', 'attempt', {
        after: task => { assert.equal(typeof task, 'function'); callbacks.push(task as () => unknown); },
        runGoogleContactsSync: async subject => { calls.push(subject); return { importedCount: 0, duplicatePhoneIssues: [] }; },
        markGoogleContactsSyncFailed: async () => { assert.fail('Successful work must not be marked failed.'); },
    });
    assert.deepEqual(calls, []);
    assert.equal(callbacks.length, 1);
    await callbacks[0]();
    assert.deepEqual(calls, ['owned-user']);
});

test('deferred Contacts errors update the existing recoverable sync state', async () => {
    const { scheduleGoogleContactsSyncInBackground } = await import('@/services/google/start-contacts-sync');
    const callbacks: Array<() => unknown> = [];
    const failures: string[][] = [];
    scheduleGoogleContactsSyncInBackground('owned-user', 'attempt', {
        after: task => { callbacks.push(task as () => unknown); },
        runGoogleContactsSync: async () => { throw new Error('Fixture provider unavailable'); },
        markGoogleContactsSyncFailed: async (subject, message) => { failures.push([subject, message]); },
    });
    assert.deepEqual(failures, []);
    await callbacks[0]();
    assert.deepEqual(failures, [['owned-user', 'Fixture provider unavailable']]);
});

test('replaced sync attempts cannot publish a directory or report a completed import', async () => {
    const { runGoogleContactsSyncWithDependencies } = await import('./start-contacts-sync');
    const { claimContactPublication, GoogleSyncConflictError } = await import('./sync-attempt');
    const db = { collection: () => ({
        updateOne: async (filter: Record<string, unknown>) => {
            assert.equal(filter.authSubject, 'owner');
            assert.equal(filter['googleSync.status'], 'syncing');
            assert.equal(filter['googleSync.attemptId'], 'old');
            return { matchedCount: 0 };
        },
    }) };
    await assert.rejects(claimContactPublication(db as never, 'owner', 'old'), GoogleSyncConflictError);
    await assert.rejects(runGoogleContactsSyncWithDependencies('owner', {
        findUserByAuthSubject: async () => ({ googleSync: { status: 'syncing', attemptId: 'old' } }) as never,
        getOAuth2Client: () => ({ setCredentials() {}, credentials: {} }) as never,
        readStoredGoogleRefreshToken: () => 'fixture',
        syncContactsBackground: async () => ({ importedCount: 0, duplicatePhoneIssues: [] }),
        updateGoogleSyncState: async (_, patch, guard) => {
            assert.equal('refreshToken' in patch, false);
            assert.equal(guard['googleSync.attemptId'], 'old');
            return null;
        },
    }, 'old'), GoogleSyncConflictError);
});

test('duplicate warnings count contact IDs and omit address book details from logs', async t => {
    const { logger } = await import('@/lib/logger');
    const { logDuplicateNormalizedPhones } = await import('./contacts-sync');
    const warn = t.mock.method(logger, 'warn', () => {});
    const contact = { name: 'Sample Caller', phoneNumbers: ['555-0100', '5550100'], googleContactId: 'people/1' };
    assert.deepEqual(logDuplicateNormalizedPhones([contact]), []);
    assert.deepEqual(logDuplicateNormalizedPhones([contact, { ...contact, googleContactId: 'people/2' }]),
        [{ names: ['Sample Caller', 'Sample Caller'], phoneNumber: '5550100' }]);
    assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['Duplicate phone numbers across Google contacts', { count: 1 }]]);
});

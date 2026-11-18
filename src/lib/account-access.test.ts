import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { NextRequest } from 'next/server';
import { credentialSurvivesRevocation } from './account-access';
import type { SessionUser } from './auth/types';
import type { User } from './db/types';

const key = Symbol.for('callery.test.account-access');
type State = { identity: SessionUser | null; user: Partial<User>; sync: { authSubject: string; iat: number } | null };
const shared = globalThis as typeof globalThis & { [key]: State };
const s = `globalThis[Symbol.for('callery.test.account-access')]`;
const hooks = registerHooks({ resolve(specifier, context, next) {
    let source: string | undefined;
    if (context.parentURL?.endsWith('/lib/auth-utils.ts')) {
        if (specifier === './auth/server') source = `export async function getSessionUser(){return ${s}.identity;}`;
        if (specifier === './db/users') source = `export async function findUserByAuthSubject(){return ${s}.user;}`;
        if (specifier === './mobile-sync-session-token') source = `export async function verifyMobileSyncSessionToken(){return ${s}.sync;}`;
    }
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : next(specifier, context);
} });
const { getRequestIdentity, getMobileSyncUserFromRequest } = await import('./auth-utils');
hooks.deregister();

test('revocation requires a valid original credential time strictly after the cutoff', () => {
    const cutoff = new Date('2030-01-01T00:00:00.123Z');
    assert.equal(credentialSurvivesRevocation(undefined), true);
    for (const value of [undefined, null, 'invalid', new Date('invalid'), cutoff, cutoff.getTime(), new Date(cutoff.getTime() - 1)]) {
        assert.equal(credentialSurvivesRevocation(value, cutoff), false);
    }
    assert.equal(credentialSurvivesRevocation(new Date(cutoff.getTime() + 1), cutoff), true);
    assert.equal(credentialSurvivesRevocation('2030-01-01T00:00:00.124Z', cutoff), true);
});

test('restored accounts reject old cookie/bearer sessions and mobile tokens while accepting a fresh login', async () => {
    const cutoff = new Date('2030-01-01T00:00:00Z');
    const request = new NextRequest('https://app.example.test', { headers: { authorization: 'Bearer fixture' } });
    shared[key] = { user: { authSubject: 'owner', accessRevokedAt: cutoff },
        identity: { subject: 'owner', email: 'owner@example.test', sessionCreatedAt: new Date(cutoff.getTime() - 1000) },
        sync: { authSubject: 'owner', iat: cutoff.getTime() / 1000 } };
    assert.equal(await getRequestIdentity(request), null);
    assert.equal(await getMobileSyncUserFromRequest(request), null);
    shared[key].identity!.sessionCreatedAt = new Date(cutoff.getTime() + 1);
    assert.equal((await getRequestIdentity(request))?.subject, 'owner');
    shared[key].sync!.iat++;
    assert.equal(await getMobileSyncUserFromRequest(request), 'owner');
    for (const patch of [{ disabled: true }, { softDelete: { isDeleted: true } }, { teamInvitationPending: true }]) {
        shared[key].user = { accessRevokedAt: cutoff, ...patch } as Partial<User>;
        assert.equal(await getRequestIdentity(request), null);
        assert.equal(await getMobileSyncUserFromRequest(request), null);
    }
});

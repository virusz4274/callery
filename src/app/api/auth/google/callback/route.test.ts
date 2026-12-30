import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';
import { NextRequest } from 'next/server';
import { createContactsState } from '@/services/google/contacts-authorization';

const account = { subject: 'subject-a', id: 'account-a' };
const key = Symbol.for('callery.test.google-callback');
const world = globalThis as typeof globalThis & { [key]?: { account: typeof account | null; binding?: string; calls: number } };
const fixture = world[key] = { account, calls: 0 } as NonNullable<typeof world[typeof key]>;
after(() => { delete world[key]; });
const ref = "globalThis[Symbol.for('callery.test.google-callback')]";
const hook = registerHooks({ resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/api/auth/google/callback/route.ts')) return next(specifier, context);
    const sources: Record<string, string> = {
        'next/headers': `export async function cookies(){return {get:()=>({value:${ref}.binding}),delete:()=>{delete ${ref}.binding}}}`,
        '@/lib/auth/browser-account': `export async function currentBrowserAccount(){return ${ref}.account}`,
        '@/services/google/start-contacts-sync': `export async function startGoogleContactsSync(){${ref}.calls++;return {success:true}}`,
    };
    return specifier in sources ? { url: 'data:text/javascript,' + encodeURIComponent(sources[specifier]), shortCircuit: true } : next(specifier, context);
} });
const { GET } = await import('./route');
hook.deregister();

function callback(state: string, extra = '') {
    return GET(new NextRequest('https://example.test/api/auth/google/callback?state=' + state + '&code=synthetic&returnTo=https://example.invalid' + extra));
}

test('Contacts callback consumes the browser binding and never redirects to arbitrary URLs', async () => {
    for (const mobile of [true, false]) {
        const { state, binding } = createContactsState(account, mobile);
        Object.assign(fixture, { account, binding, calls: 0 });
        const response = await callback(state);
        const destination = new URL(response.headers.get('location')!);
        assert.equal(destination.origin, new URL(process.env.NEXT_PUBLIC_APP_URL!).origin);
        assert.equal(destination.pathname + destination.search, mobile ? '/oauth/google-contacts?result=return' : '/settings?tab=sources&google_sync=started');
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(fixture.binding, undefined);
        assert.equal(fixture.calls, 1);
        await callback(state);
        assert.equal(fixture.calls, 1);
    }
});

test('a changed account, cancelled consent or duplicate callback fields prevent Google token exchange', async () => {
    const { state, binding } = createContactsState(account, true);
    for (const [user, extra] of [[null, ''], [{ ...account, id: 'account-b' }, ''], [account, '&error=denied'], [account, '&code=duplicate'], [account, '&state=duplicate']] as const) {
        Object.assign(fixture, { account: user, binding, calls: 0 });
        const response = await callback(state, extra);
        assert.equal(fixture.calls, 0);
        assert.equal(fixture.binding, undefined);
        assert.equal(new URL(response.headers.get('location')!).search, '?result=failed');
    }
});

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

const key = Symbol.for('callery.test.browser-account');
const account = { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', subject: 'signed-in-subject', email: 'synthetic@example.test', isAdmin: false };
const world = globalThis as typeof globalThis & { [key]?: typeof account | null };
after(() => { delete world[key]; });
const hook = registerHooks({ resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/oauth/account/page.tsx') && !context.parentURL?.endsWith('/oauth/google-contacts/page.tsx')) return next(specifier, context);
    const sources: Record<string, string> = {
        'next/navigation': 'export function redirect(url){throw new Error(url)}',
        '@/components/oauth/account-controls': 'export function AccountControls(props){return props.section + " controls for " + props.subject}',
        '@/components/oauth/sign-in-again': 'export function OAuthSignInAgain(){return "account mismatch"}',
        '@/lib/auth/browser-account': "export async function currentBrowserAccount(){return globalThis[Symbol.for('callery.test.browser-account')]}",
    };
    return specifier in sources ? { url: 'data:text/javascript,' + encodeURIComponent(sources[specifier]), shortCircuit: true } : next(specifier, context);
} });
const { default: accountPage } = await import('@/app/(app)/oauth/account/page');
const { default: googlePage } = await import('@/app/(app)/oauth/google-contacts/page');
hook.deregister();

test('focused browser operations require matching sign-in and never accept an external return URL', async () => {
    for (const section of ['close', 'integrations', 'password', 'google-contacts']) {
        const google = section === 'google-contacts';
        const page = google ? googlePage : accountPage;
        const params = { account: account.id, section, returnTo: 'https://external.invalid' };
        const render = async () => renderToStaticMarkup(await page({ searchParams: Promise.resolve(params) }));
        world[key] = null;
        const redirect = '/oauth/' + (google ? 'google-contacts' : 'account') + '?account=' + account.id + (google ? '' : '&section=' + section);
        await assert.rejects(render(), { message: '/login?' + new URLSearchParams({ redirect }) });
        world[key] = { ...account, id: 'bbbbbbbbbbbbbbbbbbbbbbbb' };
        assert.equal(await render(), 'account mismatch');
        world[key] = account;
        const result = await render();
        if (google) assert.match(result, /Continue to Google/);
        else assert.equal(result, section + ' controls for ' + account.subject);
        assert.doesNotMatch(result, /external.invalid|\/settings|\/billing/);
    }
});

test('unknown actions and ambiguous account parameters do not mount an account control', async () => {
    world[key] = account;
    for (const params of [{ account: account.id, section: 'billing' }, { account: [account.id, account.id], section: 'password' }]) {
        const result = renderToStaticMarkup(await accountPage({ searchParams: Promise.resolve(params) }));
        assert.match(result, /Return to the app/);
    }
});

import 'server-only';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { cookies } from 'next/headers';
import { getAuthSecret } from '@/lib/auth/config';
import { currentBrowserAccount } from '@/lib/auth/browser-account';
import { serverEnv } from '@/lib/config';
import { buildGoogleContactsAuthUrl } from './oauth';

export const contactsCookie = 'google_oauth_state';
export const mobileContactsPath = '/oauth/google-contacts';
const lifetimeSeconds = 600;
type Account = { subject: string; id: string };

// Keep account identifiers out of Google's URL. The callback must match the
// original browser, account, purpose and time window even after a login change.
function accountBinding(account: Account, state: string) {
    return createHmac('sha256', getAuthSecret())
        .update(JSON.stringify(['google-contacts', account.subject, account.id, state])).digest('base64url');
}

export function createContactsState(account: Account, mobile: boolean, now = Date.now()) {
    const state = [mobile ? 'mobile' : 'web', now, randomUUID()].join('.');
    return { state, binding: accountBinding(account, state) };
}

export function verifyContactsState(account: Account | null, state: string | null, binding?: string, now = Date.now()) {
    if (!account || !state || !binding || !/^(web|mobile)\.\d{13}\.[a-f0-9-]{36}$/.test(state)) return false;
    const age = now - Number(state.split('.')[1]);
    if (age < 0 || age >= lifetimeSeconds * 1000) return false;
    const expected = Buffer.from(accountBinding(account, state)), received = Buffer.from(binding);
    return expected.length === received.length && timingSafeEqual(expected, received);
}

export async function beginContactsAuthorization(expectedAccountId?: string) {
    const account = await currentBrowserAccount();
    if (!account || (expectedAccountId !== undefined && expectedAccountId !== account.id)) throw new Error('Unauthorized');
    const { state, binding } = createContactsState(account, expectedAccountId !== undefined);
    const url = buildGoogleContactsAuthUrl(state);
    (await cookies()).set(contactsCookie, binding, {
        httpOnly: true, secure: serverEnv.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: lifetimeSeconds,
    });
    return { url };
}

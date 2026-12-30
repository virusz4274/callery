import { currentBrowserAccount } from '@/lib/auth/browser-account';
import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { buildAppUrl } from '@/lib/public-url';
import { startGoogleContactsSync } from '@/services/google/start-contacts-sync';
import { contactsCookie, mobileContactsPath, verifyContactsState } from '@/services/google/contacts-authorization';

export async function GET(request: NextRequest) {
    const { searchParams } = new URL(request.url);
    const code = searchParams.get('code'), state = searchParams.get('state');
    const cookieStore = await cookies();
    const binding = cookieStore.get(contactsCookie)?.value;
    cookieStore.delete(contactsCookie);
    const mobile = state?.startsWith('mobile.');
    const destination = buildAppUrl(mobile ? mobileContactsPath : '/settings?tab=sources', request);
    const finish = (success: boolean) => {
        if (mobile) destination.searchParams.set('result', success ? 'return' : 'failed');
        else if (success) destination.searchParams.set('google_sync', 'started');
        else destination.searchParams.set('error', 'Google Contacts could not connect. Please try again.');
        const response = NextResponse.redirect(destination);
        response.headers.set('Cache-Control', 'no-store');
        response.headers.set('Referrer-Policy', 'no-referrer');
        return response;
    };
    if (!code || !binding || searchParams.has('error') || searchParams.getAll('state').length !== 1 || searchParams.getAll('code').length !== 1) {
        return finish(false);
    }
    try {
        const account = await currentBrowserAccount();
        if (!verifyContactsState(account, state, binding)) return finish(false);
        const result = await startGoogleContactsSync(code);
        return finish(result.success);
    } catch {
        // No provider error, authorization code or raw callback URL in logs or redirects.
        return finish(false);
    }
}

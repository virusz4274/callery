import { currentBrowserAccount } from '@/lib/auth/browser-account';
import { redirect } from 'next/navigation';
import { OAuthSignInAgain } from '@/components/oauth/sign-in-again';
import { buildLoginRedirectHref } from '@/lib/auth-redirect';
import { beginContactsAuthorization, mobileContactsPath } from '@/services/google/contacts-authorization';

export const metadata = { title: 'Connect Google Contacts | Callery', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

function ReturnToApp({ failed }: { failed: boolean }) {
    return <div className="mx-auto w-full max-w-xl space-y-3 px-5 py-12">
        <h1 className="text-2xl font-semibold tracking-tight">{failed ? 'Google Contacts couldn’t connect' : 'Return to Callery'}</h1>
        <p className="text-muted">{failed
            ? 'Close this tab and try again from Contacts in the app. Use the same Callery account on your phone and in this browser.'
            : 'Close this tab and open Contacts in the app to check sync progress.'}</p>
    </div>;
}

export default async function GoogleContactsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
    const { account, result } = await searchParams;
    if (result || typeof account !== 'string' || !/^[a-f0-9]{24}$/.test(account)) return <ReturnToApp failed={result !== 'return'} />;
    const loginUrl = buildLoginRedirectHref(mobileContactsPath + '?account=' + account);
    const current = await currentBrowserAccount();
    if (!current) redirect(loginUrl);
    if (current.id !== account) return <OAuthSignInAgain loginUrl={loginUrl} accountMismatch />;
    const expectedAccount = current.id;

    async function approve() {
        'use server';
        let url: string;
        try { ({ url } = await beginContactsAuthorization(expectedAccount)); }
        catch { redirect(mobileContactsPath + '?result=failed'); }
        redirect(url);
    }

    return <div className="mx-auto my-auto w-full max-w-xl px-4 py-8">
        <section className="space-y-5 rounded-2xl border border-border bg-surface p-6 sm:p-8">
            <h1 className="text-2xl font-semibold tracking-tight">Connect Google Contacts</h1>
            <p className="break-words">Sync contacts to your Callery account <strong>{current.email}</strong>.</p>
            <p className="text-sm leading-6 text-muted">Callery uses read-only access to match callers with names, phone numbers, primary email addresses, job titles and companies. You can disconnect Google Contacts in the app.</p>
            <form action={approve}>
                <button className="min-h-12 w-full rounded-xl bg-accent px-5 py-3 font-medium text-accent-foreground" type="submit">Continue to Google</button>
            </form>
            <p className="text-sm text-muted">To cancel, close this tab.</p>
        </section>
    </div>;
}
